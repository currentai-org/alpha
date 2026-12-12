/**
 * The rest of a person's Open WebUI: folders, memories, notes and share links.
 *
 * @remarks
 * Folders are copied under their own ids into `conversation_folders` (Personal, not a team workspace),
 * parents before children, and a chat names its folder on its first import, as it does a pin. A folder
 * whose parent is not one of the same person's folders sits at the top.
 *
 * Each memory becomes a memory note (Settings → Memory). Open WebUI gives a memory no title, so the note
 * takes its first line; it loads only when it matches the message, which is how Open WebUI recalls a
 * memory. Each note becomes a Markdown file in the person's files, `notes/owui-<id>-<title>.md`, through
 * the same upload path an imported file takes (files.ts). A share link keeps its token, so Open WebUI's
 * `/s/<token>` can be sent on to Alpha's `/r/<token>`, and its snapshot is the chat as it was when shared.
 *
 * `open_webui_import_ids` records each one with a hash of what was written (idMap.ts). A rerun finds it
 * there, so nothing is written twice, and brings it up to date when it was edited in Open WebUI since: a
 * memory's text, a note's file, a link's snapshot. Alpha wins a clash. A memory the person also edited in
 * Alpha, anything they deleted or revoked in Alpha, and a link that has expired are kept as Alpha has them
 * and named in the report's `kept`, so an edit at the source is never lost silently and a deletion is never
 * undone.
 */
import { and, eq } from "drizzle-orm";
import { ObjectId } from "bson";
import { getDb, withTransaction } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { newId } from "$lib/chat/server/db/ids";
import { collections } from "$lib/chat/server/database";
import { MAX_MEMORY_NOTES, MAX_NOTE_BODY_CHARS, MAX_NOTE_TITLE_CHARS } from "$lib/chat/server/db/memoryNotes";
import { cleanFolderName } from "$lib/chat/utils/chatFolders";
import { buildShareSnapshot } from "$lib/chat/server/share/snapshot";
import { isShareToken, shareLinkExpired } from "$lib/chat/server/share/sharedConversations";
import { convertChat, epochToMs, IMPORT_ORIGIN } from "./convert";
import { importEntries, recordImportId, sourceHash, type ImportedEntry } from "./idMap";
import type { FileDeps } from "./files";
import type { SourceFolder, SourceMemory, SourceNote, SourceShare } from "./sourceRows";
import type { Tally, UserReport } from "./report";

/** Who a source row's owner is in Alpha: their shadow id, "dry" on a dry run, or the reason there is none. */
export type OwnerOf = (sourceUserId: string) => ObjectId | "dry" | { skip: string };

/** What writing one row came to: stored (new or already there), updated from the source, kept as Alpha has it, or skipped. */
type Outcome = "stored" | "updated" | { kept: string } | { skip: string };

type TallyOf = (r: UserReport) => Tally;

/** Counts `rows` into each owner's tally and calls `write` for each one with an owner; a throw skips the row. */
async function each<T extends { id: string; userId: string }>(
	rows: readonly T[],
	reportOf: (userId: string) => UserReport,
	pick: TallyOf,
	ownerOf: OwnerOf,
	write: (row: T, owner: string, ownerId: ObjectId) => Promise<Outcome>
): Promise<void> {
	for (const row of rows) {
		const t = pick(reportOf(row.userId));
		t.in += 1;
		const owner = ownerOf(row.userId);
		if (owner === "dry") {
			t.stored += 1;
			continue;
		}
		if (!(owner instanceof ObjectId)) {
			t.skipped.push({ id: row.id, reason: owner.skip });
			continue;
		}
		let outcome: Outcome;
		try {
			outcome = await write(row, owner.toString(), owner);
		} catch (e) {
			outcome = { skip: e instanceof Error ? e.message : String(e) };
		}
		if (typeof outcome === "object" && "skip" in outcome) {
			t.skipped.push({ id: row.id, reason: outcome.skip });
			continue;
		}
		t.stored += 1;
		if (outcome === "updated") t.updated += 1;
		else if (typeof outcome === "object") t.kept.push({ id: row.id, reason: outcome.kept });
	}
}

/** One owner's id map entries of a kind, read once per run. */
function entriesCache(kind: "folder" | "memory" | "note" | "share") {
	const cache = new Map<string, Map<string, ImportedEntry>>();
	return async (owner: string) => {
		let m = cache.get(owner);
		if (!m) cache.set(owner, (m = await importEntries(kind, owner)));
		return m;
	};
}

/** Parents before children, so every parent row exists when its child is written. A loop is broken at the top. */
export function foldersInOrder(folders: readonly SourceFolder[]): SourceFolder[] {
	const byId = new Map(folders.map((f) => [f.id, f]));
	const out: SourceFolder[] = [];
	const placed = new Set<string>();
	const place = (f: SourceFolder, path: Set<string>) => {
		if (placed.has(f.id)) return;
		const parent = f.parentId ? byId.get(f.parentId) : undefined;
		if (parent && parent.userId === f.userId && !path.has(parent.id)) place(parent, new Set([...path, f.id]));
		placed.add(f.id);
		out.push(f);
	};
	for (const f of folders) place(f, new Set());
	return out;
}

/** Writes each person's folders; returns, per owner, the ids of the folders they now have. */
export async function importFolders(
	folders: readonly SourceFolder[],
	reportOf: (userId: string) => UserReport,
	ownerOf: OwnerOf
): Promise<Map<string, Set<string>>> {
	const have = new Map<string, Set<string>>();
	const f = schema.conversationFolders;
	const imported = entriesCache("folder");
	await each(foldersInOrder(folders), reportOf, (r) => r.folders, ownerOf, async (folder, owner) => {
		const name = cleanFolderName(folder.name);
		if (!name) return { skip: "the folder has no name Alpha can keep" };
		const mine = have.get(owner) ?? new Set<string>();
		have.set(owner, mine);
		if ((await imported(owner)).has(folder.id)) {
			const [kept] = await getDb().select({ userId: f.userId }).from(f).where(eq(f.id, folder.id));
			if (!kept) return { kept: "deleted in Alpha after it was imported" };
		}
		const parentId = folder.parentId && mine.has(folder.parentId) ? folder.parentId : null;
		const created = new Date(epochToMs(folder.createdAt) ?? Date.now());
		// A folder already here is the person's own: its name and place are what they made them in Alpha.
		await getDb()
			.insert(f)
			.values({ id: folder.id, userId: owner, parentId, organizationId: null, name, createdAt: created, updatedAt: created })
			.onConflictDoNothing();
		const [row] = await getDb().select({ userId: f.userId }).from(f).where(eq(f.id, folder.id));
		if (row?.userId !== owner) return { skip: "another account already has a folder with this id" };
		mine.add(folder.id);
		await recordImportId("folder", owner, folder.id, folder.id);
		return "stored";
	});
	return have;
}

/** A memory's note title: its first line, cut at a word to fit. */
export function memoryTitle(content: string): string {
	const line = content.trim().split("\n")[0].trim();
	if (line.length <= MAX_NOTE_TITLE_CHARS) return line;
	const cut = line.slice(0, MAX_NOTE_TITLE_CHARS - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > MAX_NOTE_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export async function importMemories(memories: readonly SourceMemory[], reportOf: (userId: string) => UserReport, ownerOf: OwnerOf): Promise<void> {
	const entries = entriesCache("memory");
	const m = schema.memoryNotes;
	await each(memories, reportOf, (r) => r.memories, ownerOf, async (memory, owner) => {
		const body = memory.content.trim();
		if (!body) return { skip: "the memory is empty" };
		if (body.length > MAX_NOTE_BODY_CHARS) return { skip: `the memory is longer than a memory note's ${MAX_NOTE_BODY_CHARS} characters` };
		const hash = sourceHash(body);
		const at = new Date(epochToMs(memory.updatedAt ?? memory.createdAt) ?? Date.now());
		const known = (await entries(owner)).get(memory.id);
		if (known) {
			if (known.sourceHash === hash) return "stored";
			const [note] = await getDb().select({ body: m.body }).from(m).where(and(eq(m.id, known.alphaId), eq(m.userId, owner)));
			if (!note) return { kept: "edited in Open WebUI since the first import, and deleted in Alpha; not added again" };
			if (sourceHash(note.body) !== known.sourceHash) return { kept: "edited in Open WebUI and in Alpha since the first import; Alpha's text is kept" };
			await withTransaction(async () => {
				await getDb().update(m).set({ title: memoryTitle(body), body, updatedAt: at }).where(and(eq(m.id, known.alphaId), eq(m.userId, owner)));
				await recordImportId("memory", owner, memory.id, known.alphaId, hash);
			});
			known.sourceHash = hash;
			return "updated";
		}
		const id = newId();
		const refused = await withTransaction(async () => {
			if ((await getDb().$count(m, eq(m.userId, owner))) >= MAX_MEMORY_NOTES) return `the person already keeps the most memory notes Alpha allows (${MAX_MEMORY_NOTES})`;
			await getDb()
				.insert(m)
				.values({ id, userId: owner, title: memoryTitle(body), body, everyConversation: false, createdAt: new Date(epochToMs(memory.createdAt) ?? at.getTime()), updatedAt: at });
			await recordImportId("memory", owner, memory.id, id, hash);
			return null;
		});
		if (refused !== null) return { skip: refused };
		(await entries(owner)).set(memory.id, { alphaId: id, sourceHash: hash });
		return "stored";
	});
}

/** Where a note is stored for its owner, relative to their folder. Stable across runs. */
export function notePath(note: Pick<SourceNote, "id" | "title">): string {
	const id = note.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "note";
	// eslint-disable-next-line no-control-regex -- control characters are exactly what a file name must not carry
	const title = note.title.replace(/[\\/\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "note";
	return `notes/owui-${id}-${title}.md`;
}

/** The file a note becomes: its title as a heading, then its Markdown. */
export const noteMarkdown = (note: Pick<SourceNote, "title" | "markdown">): string =>
	note.title.trim() ? `# ${note.title.trim()}\n\n${note.markdown}` : note.markdown;

export async function importNotes(
	notes: readonly SourceNote[],
	reportOf: (userId: string) => UserReport,
	ownerOf: OwnerOf,
	files: FileDeps | undefined
): Promise<void> {
	const entries = entriesCache("note");
	const stored = new Map<string, Set<string>>();
	await each(notes, reportOf, (r) => r.notes, ownerOf, async (note, owner) => {
		if (!files) return { skip: "files were not requested on this run (--no-files), and a note is stored as a file" };
		let have = stored.get(owner);
		if (!have) stored.set(owner, (have = await files.listStored(owner)));
		const text = noteMarkdown(note);
		const hash = sourceHash(text);
		const known = (await entries(owner)).get(note.id);
		// A note keeps the file it was first written to, even after a retitle in Open WebUI.
		const path = known?.alphaId ?? notePath(note);
		if (known) {
			if (known.sourceHash === hash) return "stored";
			if (!have.has(path)) return { kept: "edited in Open WebUI since the first import, and deleted in Alpha; not added again" };
			await files.upload(owner, path, new Blob([text], { type: "text/markdown" }));
			await recordImportId("note", owner, note.id, path, hash);
			known.sourceHash = hash;
			return "updated";
		}
		if (!have.has(path)) {
			await files.upload(owner, path, new Blob([text], { type: "text/markdown" }));
			have.add(path);
		}
		await recordImportId("note", owner, note.id, path, hash);
		return "stored";
	});
}

/**
 * Writes each share link onto the conversation its chat became. `model` is what the conversation is stored
 * under. A chat that was not imported has no conversation for its link to show, so the link is skipped.
 */
export async function importShares(
	shares: readonly SourceShare[],
	reportOf: (userId: string) => UserReport,
	ownerOf: OwnerOf,
	model: string
): Promise<void> {
	const entries = entriesCache("share");
	const s = schema.sharedConversations;
	await each(shares, reportOf, (r) => r.shares, ownerOf, async (share, owner, ownerId) => {
		if (!isShareToken(share.id)) return { skip: "the share token is not one Alpha can serve" };
		const hash = sourceHash(JSON.stringify(share.blob ?? null) + share.title);
		const known = (await entries(owner)).get(share.id);
		if (known?.sourceHash === hash) return "stored";
		const conversation = await collections.conversations.findOne({ userId: ownerId, syncClientId: share.chatId, syncOrigin: IMPORT_ORIGIN });
		if (!conversation) return { skip: "the shared chat was not imported, so the link has nothing to show" };
		const conversationId = conversation._id.toString();
		const [existing] = await getDb().select({ conversationId: s.conversationId, userId: s.userId, updatedAt: s.updatedAt }).from(s).where(eq(s.id, share.id));
		if (existing && (existing.conversationId !== conversationId || existing.userId !== owner)) return { skip: "another conversation already has a link with this token" };
		if (known && !existing) return { kept: "refreshed in Open WebUI since the first import, and revoked in Alpha; not made again" };
		// Updating the row would restart its lifetime and open the link again.
		if (existing && shareLinkExpired(existing.updatedAt)) return { kept: "refreshed in Open WebUI since the first import, and expired in Alpha; not opened again" };
		if (!existing) {
			const [other] = await getDb().select({ id: s.id }).from(s).where(and(eq(s.conversationId, conversationId), eq(s.userId, owner)));
			if (other) return { skip: "the conversation already has an Alpha share link, which is kept" };
		}
		const converted = convertChat(
			{ id: share.chatId, userId: share.userId, title: share.title, blob: share.blob, createdAt: share.createdAt, updatedAt: share.createdAt, archived: false, pinned: false, folderId: null, tags: [] },
			undefined
		);
		if (!converted.ok) return { skip: `the shared snapshot cannot be read: ${converted.reason}` };
		const sharedAt = new Date(epochToMs(share.createdAt) ?? Date.now());
		const snapshot = buildShareSnapshot(
			{ title: share.title || converted.value.title, model, rootMessageId: converted.value.messages[0]?.id, messages: converted.value.messages },
			undefined,
			sharedAt
		);
		const doc = snapshot as unknown as Record<string, unknown>;
		await withTransaction(async () => {
			if (existing) {
				await getDb().update(s).set({ title: snapshot.title, doc, updatedAt: new Date() }).where(and(eq(s.id, share.id), eq(s.userId, owner)));
			} else {
				// A link's lifetime runs from `updatedAt`, so an imported one gets its full lifetime from today.
				await getDb().insert(s).values({ id: share.id, conversationId, userId: owner, title: snapshot.title, doc, createdAt: sharedAt, updatedAt: new Date() });
			}
			await recordImportId("share", owner, share.id, share.id, hash);
		});
		return known ? "updated" : "stored";
	});
}
