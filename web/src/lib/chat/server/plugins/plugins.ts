// Settings → Plugins: what installing a plugin would do for this person, doing it, and what state an
// installed one is in. A plugin adds ordinary skills (db/skills.ts) and MCP servers
// (db/userMcpServers.ts), so chat runs them as it runs the person's own: the same screening of a skill's
// text, the same OAuth sign-in, and the same card before a tool that can change something.
import { ObjectId } from "bson";
import { base, mcpConnectPath } from "$lib/chat/paths";
import type { InstalledSummary, PluginNext } from "$lib/chat/plugins/listing";
import { flagEnabledOr } from "$lib/chat/server/flags";
import { collections } from "$lib/chat/server/database";
import { deletePlugin, insertPlugin, listInstalledPlugins, setPluginManifest, type InstalledPluginRow } from "$lib/chat/server/db/installedPlugins";
import { withTransaction } from "$lib/chat/server/db/client";
import { listSkills, MAX_SKILLS } from "$lib/chat/server/db/skills";
import { isUniqueViolation } from "$lib/chat/server/db/uniqueViolation";
import { getUserMcpServer, listUserMcpServers, setUserMcpServerAuth, type UserMcpServerRow } from "$lib/chat/server/db/userMcpServers";
import { GOOGLE_SERVER_NAME } from "$lib/chat/server/connectors/google";
import { serverAuth, serverRefuses, signInNeeded } from "$lib/chat/server/mcp/oauthConnect";
import { SANDBOX_SERVER_NAME } from "$lib/chat/server/mcp/sandboxServer";
import { configuredMcpServers, mcpServersEnabled } from "$lib/chat/server/mcp/servers";
import { checkNewServer, MAX_USER_MCP_SERVERS, sealServerToken, type ServerFetch } from "$lib/chat/server/mcp/userServers";
import { SKILL_CHARS_PER_TURN, skillsEnabled } from "$lib/chat/server/skills/forTurn";
import { checkSkill, type Finding } from "$lib/chat/server/skills/importCheck";
import { logger } from "$lib/chat/server/logger";
import { ssrfStrictFetch } from "$lib/chat/server/urlSafety";
import { promptName, promptSkillMd } from "$lib/chat/shared/promptSkill";
import { readSkillBundle, type SkillBundle } from "$lib/chat/shared/skillBundle";
import { loadLicense, loadPlugin } from "./catalog";
import { manifestDigest, MAX_SERVER_NAME_CHARS, serverName, type PluginManifest, type PluginServer } from "./catalogFormat";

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

/** Two addresses that are the same server. */
const sameUrl = (a: string, b: string) => new URL(a).href === new URL(b).href;

/** The first of these names nobody uses yet, which is then taken; null when all are. */
function freeName(candidates: string[], taken: Set<string>): string | null {
	const free = candidates.find((n) => n && !taken.has(n)) ?? null;
	if (free) taken.add(free);
	return free;
}

export type InstallReview = {
	/** What would be added for this person, under the names it would have here. */
	manifest: PluginManifest;
	/** Why it can't be installed now, in words the page shows; empty when it can. */
	blockers: string[];
	/** What will differ from the plugin as listed, said before the person agrees. */
	notes: string[];
	/** What the check of its skills' text found. */
	findings: Finding[];
};

/**
 * What installing this plugin would do for this person. A name they already use is never taken over: the
 * plugin's skill or server gets the plugin's name in front instead. A service they already connect to is
 * not added twice, and one past the limit on connected services is left out; both are said first.
 */
export async function installReview(userId: string, listed: PluginManifest): Promise<InstallReview> {
	const blockers: string[] = [];
	const notes: string[] = [];
	const findings: Finding[] = [];
	const manifest: PluginManifest = { ...listed, skills: [], mcpServers: [] };
	if (listed.skills.length) {
		if (!skillsEnabled()) blockers.push("Skills are turned off on this Alpha.");
		const mine = await listSkills(userId);
		const taken = new Set(mine.map((m) => m.name));
		for (const s of listed.skills) {
			const name = freeName([s.name, promptName(`${listed.id}-${s.name}`), promptName(`${s.name}-2`)], taken);
			if (!name) {
				blockers.push(`You already have a skill called /${s.name}. Delete it in Settings → Skills to install this plugin.`);
				continue;
			}
			if (name !== s.name) notes.push(`You already have a skill called /${s.name}, so this one will be /${name}.`);
			if (s.instructions.length > SKILL_CHARS_PER_TURN)
				notes.push(`/${name} is long. Chat reads its first ${SKILL_CHARS_PER_TURN.toLocaleString("en")} characters.`);
			manifest.skills.push({ ...s, name });
		}
		if (mine.length + listed.skills.length > MAX_SKILLS)
			blockers.push(`This plugin adds ${listed.skills.length} skills, and you can keep at most ${MAX_SKILLS} (you have ${mine.length}).`);
		// The check an uploaded skill passes (skills/importCheck.ts).
		for (const b of bundlesOf(manifest)) findings.push(...(await checkSkill(b)));
		if (findings.some((f) => f.level === "block")) blockers.push("One of its skills didn't pass Alpha's safety check.");
	}
	if (listed.mcpServers.length) {
		if (!mcpServersEnabled()) blockers.push("Connectors are turned off on this Alpha.");
		const own = await listUserMcpServers(userId);
		const connected = [...(await configuredMcpServers()), ...own];
		const taken = new Set([...connected.map((s) => s.name), GOOGLE_SERVER_NAME, SANDBOX_SERVER_NAME]);
		const noRoom: string[] = [];
		for (const s of listed.mcpServers) {
			const same = connected.find((c) => sameUrl(c.url, s.url));
			if (same) {
				notes.push(`You already connect to ${s.displayName}, as ${same.name} in Settings → Connectors. This plugin will use that.`);
				continue;
			}
			if (own.length + manifest.mcpServers.length >= MAX_USER_MCP_SERVERS) {
				noRoom.push(s.displayName);
				continue;
			}
			const name = freeName([s.name, serverName(listed.id), serverName(`${s.name.slice(0, MAX_SERVER_NAME_CHARS - 2)}-2`)], taken);
			const checked = checkNewServer({ name: name ?? s.name, url: s.url, token: "" }, name ? [] : [s.name], 0);
			if (!checked.ok) blockers.push(checked.error);
			else manifest.mcpServers.push({ ...s, name: checked.name });
		}
		if (noRoom.length)
			notes.push(`You can connect up to ${MAX_USER_MCP_SERVERS} services of your own, so ${noRoom.join(", ")} will be left out. Remove one in Settings → Connectors to make room.`);
	}
	if (!blockers.length && !manifest.skills.length && !manifest.mcpServers.length) blockers.push(...notes.splice(0), "So there is nothing left for this plugin to add.");
	return { manifest, blockers, notes, findings };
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

/** Asks each server that doesn't say how it lets people in. One that doesn't answer is asked again later. */
async function discoverAuth(servers: readonly PluginServer[], fetchFor: ServerFetch): Promise<PluginServer[]> {
	return Promise.all(servers.map(async (s) => (s.auth === "unknown" ? { ...s, auth: (await serverAuth(s.url, fetchFor(s.url))) ?? s.auth } : s)));
}

/** Installs what the review said it would, or changes nothing and says why in words the page shows. */
export async function installPlugin(
	userId: string,
	listed: PluginManifest,
	{ reviewed, fetchFor = () => ssrfStrictFetch, readLicense = loadLicense }: { reviewed?: string; fetchFor?: ServerFetch; readLicense?: (path: string) => Promise<string> } = {}
): Promise<{ ok: true } | { ok: false; error: string }> {
	if ((await listInstalledPlugins(userId)).some((p) => p.pluginId === listed.id)) return { ok: false, error: "This plugin is already installed." };
	const { manifest, blockers } = await installReview(userId, listed);
	if (blockers.length) return { ok: false, error: blockers.join(" ") };
	// Only what the person agreed to: the plugin, and the names and services it would have for them, as shown.
	if (reviewed !== undefined && reviewed !== manifestDigest(manifest))
		return { ok: false, error: "What this plugin would add has changed since you opened it. Nothing was installed. Look at what it adds again." };
	if (manifest.attribution?.licenseFiles.length) {
		// Kept with the skills they cover: the catalog can drop the plugin, and this person still has its text.
		try {
			manifest.attribution = { ...manifest.attribution, licenses: await Promise.all(manifest.attribution.licenseFiles.map((path) => readLicense(path))) };
		} catch (err) {
			logger.warn({ leg: "plugins", plugin: listed.id, err: err instanceof Error ? err.message : String(err) }, "[plugins] a plugin's licence could not be loaded");
			return { ok: false, error: "The licence that comes with this plugin didn't load just now, so nothing was installed. Try again in a minute." };
		}
	}
	manifest.mcpServers = await discoverAuth(manifest.mcpServers, fetchFor);
	try {
		await insertPlugin(userId, manifest, bundlesOf(manifest), () => forgetToolChoices(userId, manifest.mcpServers));
		return { ok: true };
	} catch (err) {
		// Another tab took a name between the review above and the insert.
		if (isUniqueViolation(err)) return { ok: false, error: "Something with the same name was added while this was installing. Nothing was changed. Try again." };
		throw err;
	}
}

/** The person's server that this plugin added and that still waits for a token, or null. */
async function waitingServer(userId: string, pluginId: string, serverId: string): Promise<{ row: UserMcpServerRow; plugin: InstalledPlugin } | null> {
	const plugin = (await installedPluginsFor(userId)).find((p) => p.manifest.id === pluginId);
	const state = plugin?.servers.find((s) => s.id === serverId);
	const row = state && (state.signIn === "token" || state.signIn === "check") ? await getUserMcpServer(userId, serverId) : null;
	return plugin && row ? { row, plugin } : null;
}

/** Saves the token a person pasted for one of the plugin's servers, sealed, unless the server refuses it. */
export async function saveServerToken(userId: string, pluginId: string, serverId: string, token: string, fetchFor: ServerFetch = () => ssrfStrictFetch): Promise<{ ok: true } | { ok: false; error: string }> {
	const waiting = await waitingServer(userId, pluginId, serverId);
	if (!waiting) return { ok: false, error: "This service isn't waiting for a token." };
	const { row } = waiting;
	const checked = checkNewServer({ name: row.name, url: row.url, token }, [], 0);
	if (!checked.ok) return { ok: false, error: checked.error };
	if (!checked.token) return { ok: false, error: "Paste the token first." };
	if (await serverRefuses(row.url, fetchFor(row.url), checked.token)) return { ok: false, error: "The service didn't accept that token. Check it and paste it again." };
	await setUserMcpServerAuth(userId, serverId, { credential: sealServerToken(checked.token), needsReconnect: false });
	return { ok: true };
}

/** Asks a server that didn't answer at install how it lets people in. */
export async function checkServer(userId: string, pluginId: string, serverId: string, fetchFor: ServerFetch = () => ssrfStrictFetch): Promise<{ ok: true } | { ok: false; error: string }> {
	const waiting = await waitingServer(userId, pluginId, serverId);
	if (!waiting) return { ok: true };
	const { row, plugin } = waiting;
	const auth = await serverAuth(row.url, fetchFor(row.url));
	if (!auth) return { ok: false, error: "The service still isn't answering. Try again later." };
	await withTransaction(async () => {
		await setUserMcpServerAuth(userId, serverId, { authKind: auth === "oauth" ? "oauth" : "bearer", needsReconnect: auth === "bearer" });
		await setPluginManifest(userId, pluginId, { ...plugin.manifest, mcpServers: plugin.manifest.mcpServers.map((s) => (s.name === row.name ? { ...s, auth } : s)) });
	});
	return { ok: true };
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

export type PluginServerState = {
	id: string;
	name: string;
	displayName: string;
	/** What it waits for: its sign-in page, that again, a pasted token, or an answer about which of those. */
	signIn: "connect" | "reconnect" | "token" | "check" | null;
};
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
		if (!own) return [];
		const needs = signInNeeded(own);
		return [{ id: own.id, name: s.name, displayName: s.displayName, signIn: needs === "token" && s.auth === "unknown" ? ("check" as const) : needs }];
	});
	const missing = [
		...m.skills.filter((s) => !skills.includes(s.name)).map((s) => `/${s.name}`),
		...m.mcpServers.filter((s) => !servers.some((o) => o.name === s.name)).map((s) => `the ${s.displayName} connection`),
	];
	return { manifest: m, servers, skills, missing };
}

/** What an installed plugin's button does next (plugins/listing.ts). */
export function nextFor(p: InstalledPlugin): PluginNext {
	const waiting = p.servers.filter((s) => s.signIn);
	if (waiting.length === 1) {
		const [s] = waiting;
		if (s.signIn === "connect" || s.signIn === "reconnect") return { kind: "sign-in", href: mcpConnectPath(s.id), service: s.displayName };
		return { kind: "finish", label: s.signIn === "token" ? "Add token" : "Finish" };
	}
	if (waiting.length) return { kind: "finish", label: "Sign in" };
	if (p.skills.length) return { kind: "use", prompt: `/${p.skills[0]} ` };
	if (p.servers.length) return { kind: "use", prompt: `Use ${p.servers[0].displayName} to ` };
	return { kind: "none" };
}

export function summaryOf(p: InstalledPlugin): InstalledSummary {
	return { id: p.manifest.id, displayName: p.manifest.displayName, next: nextFor(p) };
}

/** The person's installed plugins, each with the state its page shows. */
export async function installedPluginsFor(userId: string): Promise<InstalledPlugin[]> {
	const rows = await listInstalledPlugins(userId);
	if (!rows.length) return [];
	const [skillRows, serverRows] = [await listSkills(userId), await listUserMcpServers(userId)];
	return rows.map((r) => stateOf(r, skillRows, serverRows));
}

/** The nth licence a plugin's credit names: the copy kept at install, or the catalog's. Null when there is none. */
export async function licenseText(userId: string, id: string, n: number): Promise<string | null> {
	const mine = (await listInstalledPlugins(userId)).find((p) => p.pluginId === id);
	if (mine) return mine.manifest.attribution?.licenses?.[n] ?? null;
	const found = await loadPlugin(id);
	const path = found.ok ? found.manifest.attribution?.licenseFiles[n] : undefined;
	return path ? loadLicense(path).catch(() => null) : null;
}

/** The name of the plugin that added each row, by its `installedPluginId`, for Settings → Skills and Connectors. */
export async function pluginNames(userId: string, rows: readonly { installedPluginId?: string | null }[]): Promise<Map<string, { id: string; name: string }>> {
	if (!rows.some((r) => r.installedPluginId)) return new Map();
	return new Map((await listInstalledPlugins(userId)).map((p) => [p.id, { id: p.pluginId, name: p.manifest.displayName }]));
}

/** The settings page a server's sign-in goes back to: its plugin's when a plugin added it, else Connectors. */
export async function signInReturnPath(userId: string, row: Pick<UserMcpServerRow, "installedPluginId">): Promise<string> {
	const plugin = pluginsEnabled() ? (await pluginNames(userId, [row])).get(row.installedPluginId ?? "") : undefined;
	return plugin ? `${base}/settings/plugins/${plugin.id}` : `${base}/settings/connectors`;
}
