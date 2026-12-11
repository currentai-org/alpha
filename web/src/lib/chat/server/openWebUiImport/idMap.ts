/**
 * What an Open WebUI import made of each source row: the `open_webui_import_ids` table.
 *
 * @remarks
 * A rerun reads it to find what it already wrote, so a memory or a note is never added twice, and it is
 * how an old Open WebUI id (a person, a share link, a folder) is traced to its Alpha id. Every read and
 * write names the owner, so no lookup reaches another account's rows by source id alone.
 */
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { getDb } from "$lib/chat/server/db/client";
import { openWebUiImportIds, type OpenWebUiImportIdRow } from "$lib/chat/server/db/schema";

export type ImportIdKind = OpenWebUiImportIdRow["kind"];

/** The hash a source row's written content is recorded under. */
export const sourceHash = (content: string): string => createHash("sha256").update(content).digest("hex");

/**
 * Records that `sourceId` became `alphaId` for `userId`, from content hashing to `hash`. Recording it
 * again replaces the Alpha id and the hash, so the map names what the last run wrote.
 */
export async function recordImportId(kind: ImportIdKind, userId: string, sourceId: string, alphaId: string, hash: string | null = null): Promise<void> {
	await getDb()
		.insert(openWebUiImportIds)
		.values({ kind, userId, sourceId, alphaId, sourceHash: hash })
		.onConflictDoUpdate({
			target: [openWebUiImportIds.kind, openWebUiImportIds.userId, openWebUiImportIds.sourceId],
			set: { alphaId, sourceHash: hash, updatedAt: new Date() },
		});
}

export interface ImportedEntry {
	alphaId: string;
	sourceHash: string | null;
}

/** Source id to what it became (the Alpha id, and the hash of what was written), for one owner's rows of one kind. */
export async function importEntries(kind: ImportIdKind, userId: string): Promise<Map<string, ImportedEntry>> {
	const rows = await getDb()
		.select({ sourceId: openWebUiImportIds.sourceId, alphaId: openWebUiImportIds.alphaId, sourceHash: openWebUiImportIds.sourceHash })
		.from(openWebUiImportIds)
		.where(and(eq(openWebUiImportIds.kind, kind), eq(openWebUiImportIds.userId, userId)));
	return new Map(rows.map((r) => [r.sourceId, { alphaId: r.alphaId, sourceHash: r.sourceHash }]));
}

/** Source id to Alpha id, for one owner's rows of one kind. */
export async function importIds(kind: ImportIdKind, userId: string): Promise<Map<string, string>> {
	return new Map([...(await importEntries(kind, userId))].map(([k, v]) => [k, v.alphaId]));
}

/** The Open WebUI user id an account was imported from, or null for an account no import made or matched. */
export async function openWebUiUserIdOf(userId: string): Promise<string | null> {
	const [row] = await getDb()
		.select({ sourceId: openWebUiImportIds.sourceId })
		.from(openWebUiImportIds)
		.where(and(eq(openWebUiImportIds.kind, "user"), eq(openWebUiImportIds.userId, userId)))
		.limit(1);
	return row?.sourceId ?? null;
}
