// Settings → Plugins: what installing a plugin would do for this person, doing it, and what state an
// installed one is in. A plugin adds ordinary skills (db/skills.ts) and MCP servers
// (db/userMcpServers.ts), so chat runs them as it runs the person's own: the same screening of a skill's
// text, the same OAuth sign-in, and the same card before a tool that can change something.
import { ObjectId } from "bson";
import { flagEnabledOr } from "$lib/chat/server/flags";
import { collections } from "$lib/chat/server/database";
import { deletePlugin, insertPlugin, listInstalledPlugins, type InstalledPluginRow } from "$lib/chat/server/db/installedPlugins";
import { withTransaction } from "$lib/chat/server/db/client";
import { listSkills, MAX_SKILLS } from "$lib/chat/server/db/skills";
import { isUniqueViolation } from "$lib/chat/server/db/uniqueViolation";
import { listUserMcpServers, type UserMcpServerRow } from "$lib/chat/server/db/userMcpServers";
import { GOOGLE_SERVER_NAME } from "$lib/chat/server/connectors/google";
import { signInNeeded } from "$lib/chat/server/mcp/oauthConnect";
import { SANDBOX_SERVER_NAME } from "$lib/chat/server/mcp/sandboxServer";
import { configuredMcpServers, mcpServersEnabled } from "$lib/chat/server/mcp/servers";
import { checkNewServer } from "$lib/chat/server/mcp/userServers";
import { skillsEnabled } from "$lib/chat/server/skills/forTurn";
import { checkSkill, type Finding } from "$lib/chat/server/skills/importCheck";
import { promptSkillMd } from "$lib/chat/shared/promptSkill";
import { readSkillBundle, type SkillBundle } from "$lib/chat/shared/skillBundle";
import type { PluginManifest } from "./catalogFormat";

export const PLUGINS_FLAG = "plugins";

/** Whether Settings → Plugins exists on this deployment. */
export function pluginsEnabled(): boolean {
	return flagEnabledOr(PLUGINS_FLAG, () => false);
}

function bundlesOf(manifest: PluginManifest): SkillBundle[] {
	return manifest.skills.map((s) =>
		readSkillBundle([{ path: "SKILL.md", bytes: new TextEncoder().encode(promptSkillMd({ name: s.name, description: s.description, text: s.instructions })) }])
	);
}

/** Why this person can't install the plugin now (empty when they can), and what its skills' check found. */
export async function installReview(userId: string, manifest: PluginManifest): Promise<{ blockers: string[]; findings: Finding[] }> {
	const blockers: string[] = [];
	const findings: Finding[] = [];
	if (manifest.skills.length) {
		if (!skillsEnabled()) blockers.push("Skills are turned off on this Alpha.");
		const mine = await listSkills(userId);
		for (const s of manifest.skills)
			if (mine.some((m) => m.name === s.name)) blockers.push(`You already have a skill called /${s.name}. Delete it in Settings → Skills to install this plugin.`);
		if (mine.length + manifest.skills.length > MAX_SKILLS) blockers.push(`You can keep at most ${MAX_SKILLS} skills. Delete one to install this plugin.`);
		// The check an uploaded skill passes (skills/importCheck.ts).
		for (const b of bundlesOf(manifest)) findings.push(...(await checkSkill(b)));
		if (findings.some((f) => f.level === "block")) blockers.push("One of its skills didn't pass Alpha's safety check.");
	}
	if (manifest.mcpServers.length) {
		if (!mcpServersEnabled()) blockers.push("Connectors are turned off on this Alpha.");
		const own = await listUserMcpServers(userId);
		const connected = [...(await configuredMcpServers()), ...own];
		const taken = [...connected.map((s) => s.name), GOOGLE_SERVER_NAME, SANDBOX_SERVER_NAME];
		manifest.mcpServers.forEach((s, i) => {
			const same = connected.find((c) => new URL(c.url).href === new URL(s.url).href);
			const checked = checkNewServer({ name: s.name, url: s.url, token: "" }, taken, own.length + i);
			if (same) blockers.push(`You already connect to ${s.displayName}, as ${same.name} in Settings → Connectors.`);
			else if (!checked.ok) blockers.push(checked.error);
		});
	}
	return { blockers, findings };
}

/**
 * Forgets the choices saved for these servers' tools. They are kept by name and outlive a removed server,
 * so without this an "Always allow" given to an old server would carry over to a plugin's of that name.
 */
async function forgetToolChoices(userId: string, servers: readonly { name: string }[]): Promise<void> {
	if (!servers.length) return;
	const mine = { userId: new ObjectId(userId) };
	const saved = (await collections.settings.findOne(mine))?.mcpToolPolicies;
	if (!saved) return;
	const kept = Object.fromEntries(Object.entries(saved).filter(([fn]) => !servers.some((s) => fn.startsWith(`${s.name}__`))));
	await collections.settings.updateOne(mine, { $set: { mcpToolPolicies: kept, updatedAt: new Date() } });
}

/** Installs the plugin whole, or changes nothing and says why in words the page shows. */
export async function installPlugin(userId: string, manifest: PluginManifest): Promise<{ ok: true } | { ok: false; error: string }> {
	if ((await listInstalledPlugins(userId)).some((p) => p.pluginId === manifest.id)) return { ok: false, error: "This plugin is already installed." };
	const { blockers } = await installReview(userId, manifest);
	if (blockers.length) return { ok: false, error: blockers.join(" ") };
	try {
		await insertPlugin(userId, manifest, bundlesOf(manifest), () => forgetToolChoices(userId, manifest.mcpServers));
		return { ok: true };
	} catch (err) {
		// Another tab took a name between the review above and the insert.
		if (isUniqueViolation(err)) return { ok: false, error: "Something with the same name was added while this was installing. Nothing was changed. Try again." };
		throw err;
	}
}

/** Uninstalls the plugin: its skills, its servers and their stored sign-in go; anything else stays. */
export async function uninstallPlugin(userId: string, pluginId: string): Promise<boolean> {
	return withTransaction(async () => {
		const plugin = (await installedPluginsFor(userId)).find((p) => p.manifest.id === pluginId);
		if (!plugin || !(await deletePlugin(userId, pluginId))) return false;
		await forgetToolChoices(userId, plugin.servers);
		return true;
	});
}

export type PluginServerState = { id: string; name: string; displayName: string; signIn: "connect" | "reconnect" | null };
export type InstalledPlugin = {
	manifest: PluginManifest;
	/** Its servers that are still connected here. */
	servers: PluginServerState[];
	/** Its skills that are still here, by name. */
	skills: string[];
	/** What it added that the person has since deleted or replaced with their own. */
	missing: string[];
};

function stateOf(row: InstalledPluginRow, skillRows: { name: string; installedPluginId: string | null }[], serverRows: UserMcpServerRow[]): InstalledPlugin {
	const m = row.manifest;
	const skills = m.skills.map((s) => s.name).filter((n) => skillRows.some((s) => s.name === n && s.installedPluginId === row.id));
	const servers = m.mcpServers.flatMap((s) => {
		const own = serverRows.find((r) => r.name === s.name && r.installedPluginId === row.id);
		return own ? [{ id: own.id, name: s.name, displayName: s.displayName, signIn: signInNeeded(own) }] : [];
	});
	const missing = [
		...m.skills.filter((s) => !skills.includes(s.name)).map((s) => `/${s.name}`),
		...m.mcpServers.filter((s) => !servers.some((o) => o.name === s.name)).map((s) => `the ${s.displayName} connection`),
	];
	return { manifest: m, servers, skills, missing };
}

/** The person's installed plugins, each with the state its page shows. */
export async function installedPluginsFor(userId: string): Promise<InstalledPlugin[]> {
	const rows = await listInstalledPlugins(userId);
	if (!rows.length) return [];
	const [skillRows, serverRows] = [await listSkills(userId), await listUserMcpServers(userId)];
	return rows.map((r) => stateOf(r, skillRows, serverRows));
}

/** The name of the plugin that added each row, by its `installedPluginId`, for Settings → Skills and Connectors. */
export async function pluginNames(userId: string, rows: readonly { installedPluginId?: string | null }[]): Promise<Map<string, { id: string; name: string }>> {
	if (!rows.some((r) => r.installedPluginId)) return new Map();
	return new Map((await listInstalledPlugins(userId)).map((p) => [p.id, { id: p.pluginId, name: p.manifest.displayName }]));
}
