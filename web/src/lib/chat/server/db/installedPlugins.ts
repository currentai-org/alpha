/**
 * Plugins a person installed in Settings → Plugins (schema.ts's `installed_plugins`), and the skills and
 * MCP servers each one added, which name it in `installed_plugin_id`.
 *
 * An install is one transaction of plain inserts: a name that is already taken fails on its unique index
 * and takes the whole install with it, so nothing of the person's is ever overwritten and nothing is left
 * half-installed. An uninstall deletes the plugin's row, and the foreign keys' cascade removes what still
 * names it and nothing else. Every query scopes by `userId`, like the stores beside this one.
 */
import { and, asc, eq } from "drizzle-orm";
import { getDb, withTransaction } from "./client";
import { newId } from "./ids";
import { installedPlugins, skills, userMcpServers, type InstalledPluginRow } from "./schema";
import type { PluginManifest } from "$lib/chat/server/plugins/catalogFormat";
import type { SkillBundle } from "$lib/chat/shared/skillBundle";

export type { InstalledPluginRow };

export async function listInstalledPlugins(userId: string): Promise<InstalledPluginRow[]> {
	return getDb().select().from(installedPlugins).where(eq(installedPlugins.userId, userId)).orderBy(asc(installedPlugins.createdAt));
}

export async function insertPlugin(
	userId: string,
	manifest: PluginManifest,
	bundles: readonly SkillBundle[],
	/** Runs inside the install's transaction, after its rows are in. */
	also: () => Promise<void> = async () => {}
): Promise<InstalledPluginRow> {
	return withTransaction(async () => {
		const db = getDb();
		const [row] = await db.insert(installedPlugins).values({ id: newId(), userId, pluginId: manifest.id, manifest }).returning();
		const owned = { userId, installedPluginId: row.id };
		for (const b of bundles) await db.insert(skills).values({ id: newId(), ...owned, name: b.name, description: b.description, source: b.source });
		for (const s of manifest.mcpServers)
			await db.insert(userMcpServers).values({
				id: newId(),
				...owned,
				name: s.name,
				url: s.url,
				authKind: s.auth === "oauth" ? "oauth" : "bearer",
				// Out of every turn until the person gives it the token it wants, or it says what it wants.
				needsReconnect: s.auth === "bearer" || s.auth === "unknown",
			});
		await also();
		return row;
	});
}

/** Records what an installed plugin turned out to need (plugins.ts checkServer). */
export async function setPluginManifest(userId: string, pluginId: string, manifest: PluginManifest): Promise<void> {
	await getDb()
		.update(installedPlugins)
		.set({ manifest })
		.where(and(eq(installedPlugins.userId, userId), eq(installedPlugins.pluginId, pluginId)));
}

/** Removes the plugin and everything it still owns. False when the person has no such plugin. */
export async function deletePlugin(userId: string, pluginId: string): Promise<boolean> {
	const rows = await getDb()
		.delete(installedPlugins)
		.where(and(eq(installedPlugins.userId, userId), eq(installedPlugins.pluginId, pluginId)))
		.returning({ id: installedPlugins.id });
	return rows.length > 0;
}
