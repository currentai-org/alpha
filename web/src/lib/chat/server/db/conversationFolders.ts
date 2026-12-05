/**
 * A person's own chat folders: named, nestable, to sort the sidebar's chats.
 *
 * @remarks
 * Shaped as Open WebUI keeps them, so its import is a copy: one `conversation_folders` row per folder,
 * `parent_id` naming the folder it sits in, and a chat naming its folder in `conversations.folder_id`.
 * Folders are typed by the person; no model writes them.
 *
 * Signed-in accounts only, since the row is keyed on the shadow `users` id. Deleting a folder deletes
 * the folders under it and never a chat: the chats in any of them go back to the plain list.
 *
 * Every change to the tree locks the person's folder rows first, so two changes at once (two moves
 * that would make a loop between them, or a chat moved into a folder being deleted) run one after the
 * other and each sees what the other did.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, withTransaction } from "./client";
import { newId } from "./ids";
import * as schema from "./schema";
import { collections } from "$lib/chat/server/database";
import { cleanFolderName, FOLDER_DEPTH_MAX, FOLDER_NAME_MAX, type ChatFolder } from "$lib/chat/utils/chatFolders";

export { FOLDER_DEPTH_MAX, FOLDER_NAME_MAX } from "$lib/chat/utils/chatFolders";
export type ConversationFolder = ChatFolder;

/** A request the folder store refuses: the route answers with `status` and the message. */
export class FolderError extends Error {
	constructor(
		readonly status: 400 | 404,
		message: string
	) {
		super(message);
	}
}

/** The guest's answer on every folder write: a folder is kept on the account. */
export const SIGN_IN_FOR_FOLDERS = "Sign in to use folders.";

const f = schema.conversationFolders;
const NOT_FOUND = "Folder not found";

/** `userId`'s folders, by name: the sidebar draws the tree from this flat list. */
export async function listFolders(userId: string): Promise<ConversationFolder[]> {
	return getDb()
		.select({ id: f.id, parentId: f.parentId, name: f.name })
		.from(f)
		.where(eq(f.userId, userId))
		.orderBy(sql`lower(${f.name})`, f.id);
}

/** Every folder `userId` has, id to name. Export reads this to write names rather than ids. */
export async function folderNames(userId: string): Promise<Map<string, string>> {
	const rows = await getDb().select({ id: f.id, name: f.name }).from(f).where(eq(f.userId, userId));
	return new Map(rows.map((r) => [r.id, r.name]));
}

/** The person's folders, locked until the transaction ends. Call inside withTransaction only. */
async function lockedFolders(userId: string): Promise<ConversationFolder[]> {
	return getDb()
		.select({ id: f.id, parentId: f.parentId, name: f.name })
		.from(f)
		.where(eq(f.userId, userId))
		.for("update");
}

function nameOrThrow(raw: unknown): string {
	const name = cleanFolderName(raw);
	if (!name) throw new FolderError(400, `A folder name must be 1 to ${FOLDER_NAME_MAX} characters`);
	return name;
}

/** How deep `id` sits: 1 at the top. A loop in imported data stops the count rather than spinning. */
function depthOf(byId: Map<string, ConversationFolder>, id: string): number {
	let depth = 0;
	for (let at: string | null = id; at && depth <= byId.size; at = byId.get(at)?.parentId ?? null) depth++;
	return depth;
}

/** `id` and every folder under it. */
function subtree(folders: readonly ConversationFolder[], id: string): string[] {
	const out = [id];
	for (let i = 0; i < out.length; i++) {
		for (const c of folders) if (c.parentId === out[i] && !out.includes(c.id)) out.push(c.id);
	}
	return out;
}

/** How many levels the folder `id` and those under it take up: 1 for a folder with none. */
function height(folders: readonly ConversationFolder[], id: string, seen = new Set<string>()): number {
	seen.add(id);
	let most = 0;
	for (const c of folders) if (c.parentId === id && !seen.has(c.id)) most = Math.max(most, height(folders, c.id, seen));
	return most + 1;
}

/** Refuses a parent that is not one of the person's folders, or one at the depth limit already. */
function checkParent(byId: Map<string, ConversationFolder>, parentId: string, levels: number) {
	if (!byId.has(parentId)) throw new FolderError(404, NOT_FOUND);
	if (depthOf(byId, parentId) + levels > FOLDER_DEPTH_MAX) {
		throw new FolderError(400, `Folders nest at most ${FOLDER_DEPTH_MAX} deep`);
	}
}

/** Creates a folder for `userId`, at the top or inside `parentId`, which must be one of theirs. */
export async function createFolder(
	userId: string,
	rawName: unknown,
	parentId: string | null = null
): Promise<ConversationFolder> {
	const name = nameOrThrow(rawName);
	return withTransaction(async () => {
		if (parentId !== null) {
			const folders = await lockedFolders(userId);
			checkParent(new Map(folders.map((x) => [x.id, x])), parentId, 1);
		}
		const folder = { id: newId(), parentId, name };
		await getDb().insert(f).values({ ...folder, userId });
		return folder;
	});
}

/** Renames one of `userId`'s folders. */
export async function renameFolder(userId: string, id: string, rawName: unknown): Promise<ConversationFolder> {
	const name = nameOrThrow(rawName);
	const [row] = await getDb()
		.update(f)
		.set({ name, updatedAt: new Date() })
		.where(and(eq(f.id, id), eq(f.userId, userId)))
		.returning({ id: f.id, parentId: f.parentId, name: f.name });
	if (!row) throw new FolderError(404, NOT_FOUND);
	return row;
}

/**
 * Moves one of `userId`'s folders, with everything under it, inside `parentId` (null for the top).
 * A folder cannot go inside itself or a folder under it, and the move may not push anything past
 * {@link FOLDER_DEPTH_MAX}.
 */
export async function moveFolder(userId: string, id: string, parentId: string | null): Promise<ConversationFolder> {
	return withTransaction(async () => {
		const folders = await lockedFolders(userId);
		const byId = new Map(folders.map((x) => [x.id, x]));
		const folder = byId.get(id);
		if (!folder) throw new FolderError(404, NOT_FOUND);
		if (parentId !== null) {
			if (subtree(folders, id).includes(parentId)) {
				throw new FolderError(400, "A folder cannot go inside itself or a folder within it");
			}
			checkParent(byId, parentId, height(folders, id));
		}
		await getDb()
			.update(f)
			.set({ parentId, updatedAt: new Date() })
			.where(and(eq(f.id, id), eq(f.userId, userId)));
		return { ...folder, parentId };
	});
}

/**
 * Deletes one of `userId`'s folders and every folder under it, in one transaction. The chats in any of
 * them stay, back in the plain list: their folder is cleared in the column and in the stored document
 * alike, and their place in the list (updated_at) is left as it was.
 */
export async function deleteFolder(userId: string, id: string): Promise<{ folders: number; conversations: number }> {
	return withTransaction(async () => {
		const folders = await lockedFolders(userId);
		if (!folders.some((x) => x.id === id)) throw new FolderError(404, NOT_FOUND);
		const ids = subtree(folders, id);
		const c = schema.conversations;
		const freed = await getDb()
			.update(c)
			.set({ folderId: null, doc: sql`${c.doc} - 'folderId'` })
			.where(and(eq(c.userId, userId), inArray(c.folderId, ids)))
			.returning({ id: c.id });
		const deleted = await getDb()
			.delete(f)
			.where(and(eq(f.userId, userId), inArray(f.id, ids)))
			.returning({ id: f.id });
		return { folders: deleted.length, conversations: freed.length };
	});
}

/**
 * Puts one of `userId`'s chats in `folderId`, one of their folders, or takes it out with null. `where`
 * is the caller's ownership filter for the chat (authCondition plus its id). False when no chat
 * matched. The folder's row stays locked until the chat is written, so a delete of the folder at the
 * same moment cannot leave the chat in a folder that is gone.
 */
export async function setConversationFolder(
	userId: string,
	where: Record<string, unknown>,
	folderId: string | null
): Promise<boolean> {
	return withTransaction(async () => {
		if (folderId !== null) {
			const [own] = await getDb()
				.select({ id: f.id })
				.from(f)
				.where(and(eq(f.id, folderId), eq(f.userId, userId)))
				.for("update");
			if (!own) throw new FolderError(404, NOT_FOUND);
		}
		const update = folderId === null ? { $unset: { folderId: 1 } } : { $set: { folderId } };
		const res = await collections.conversations.updateOne(where, update);
		return res.matchedCount > 0;
	});
}
