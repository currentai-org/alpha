/**
 * What `scripts/open-webui-import-check.ts` expects back from a real Open WebUI 0.12.0 after importing
 * Alpha's chat file, kept free of I/O so it can be unit-tested.
 *
 * @remarks
 * The import body is the one Open WebUI's own Settings → Data Controls → Import chats sends
 * (`importChatsHandler` in `src/lib/components/chat/Settings/DataControls.svelte`, v0.12.0): each file
 * entry cut down to `ChatImportForm`'s fields, wrapped as `{ chats }` (`ChatsImportForm`).
 *
 * Which list a chat shows in follows `models/chats.py` at v0.12.0: `GET /chats/list` leaves out pinned
 * and archived chats, `?include_pinned=true` adds the pinned ones back, `GET /chats/pinned` is pinned and
 * not archived, and `GET /chats/archived` is every archived chat. A fresh container holds only what was
 * imported, so every list is compared as an exact set of titles.
 */
import type { ChatFileEntry } from "../../src/lib/chat/shared/openWebUiImport/chatFile";

/** One entry of `ChatsImportForm.chats`, shaped as Open WebUI's own import screen sends it. */
export interface ChatImportForm {
	chat: ChatFileEntry["chat"];
	meta: ChatFileEntry["meta"];
	variables: Record<string, never>;
	pinned: boolean;
	archived: boolean;
	folder_id: null;
	created_at: number | null;
	updated_at: number | null;
}

export function toImportBody(file: ChatFileEntry[]): { chats: ChatImportForm[] } {
	return {
		chats: file.map((entry) => ({
			chat: entry.chat,
			meta: entry.meta ?? {},
			variables: {},
			pinned: entry.pinned ?? false,
			archived: entry.archived ?? false,
			folder_id: entry.folder_id ?? null,
			created_at: entry.created_at ?? null,
			updated_at: entry.updated_at ?? null,
		})),
	};
}

/** The four list endpoints the check reads, by the path it reads them at. */
export const LIST_PATHS = {
	list: "/api/v1/chats/list",
	listWithPinned: "/api/v1/chats/list?include_pinned=true",
	pinned: "/api/v1/chats/pinned",
	archived: "/api/v1/chats/archived",
} as const;
export type ListName = keyof typeof LIST_PATHS;

/** The titles each list must show, sorted, for the chats as the file wrote them. */
export function expectedLists(
	file: Pick<ChatFileEntry, "title" | "pinned" | "archived">[]
): Record<ListName, string[]> {
	const titles = (keep: (c: (typeof file)[number]) => boolean) =>
		file
			.filter(keep)
			.map((c) => c.title)
			.sort();
	return {
		list: titles((c) => !c.pinned && !c.archived),
		listWithPinned: titles((c) => !c.archived),
		pinned: titles((c) => c.pinned && !c.archived),
		archived: titles((c) => c.archived),
	};
}

/** Every list whose titles differ from what the file implies; empty when all four match. */
export function listMismatches(
	expected: Record<ListName, string[]>,
	actual: Record<ListName, { title: string }[]>
): string[] {
	return (Object.keys(LIST_PATHS) as ListName[]).flatMap((name) => {
		const got = (actual[name] ?? []).map((c) => c.title).sort();
		const want = expected[name];
		return JSON.stringify(got) === JSON.stringify(want)
			? []
			: [`${LIST_PATHS[name]}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`];
	});
}

/** A chat as `POST /chats/import` returns it (`ChatResponse`), with only the fields the check reads. */
export interface ImportedChat {
	id: string;
	title: string;
	pinned?: boolean | null;
	archived: boolean;
	chat: { history?: { messages?: Record<string, unknown> } };
}

/**
 * Every way the import response differs from the file: a missing or extra title, a pin or archive
 * flag not kept, or a message tree that lost messages. Empty when the import kept all of it.
 */
export function importMismatches(file: ChatFileEntry[], imported: ImportedChat[]): string[] {
	const out: string[] = [];
	if (imported.length !== file.length) out.push(`import returned ${imported.length} chats for ${file.length} written`);
	const byTitle = new Map(imported.map((c) => [c.title, c]));
	for (const entry of file) {
		const got = byTitle.get(entry.title);
		if (!got) {
			out.push(`"${entry.title}" missing from the import response`);
			continue;
		}
		if (Boolean(got.pinned) !== entry.pinned)
			out.push(`"${entry.title}": pinned ${got.pinned}, written ${entry.pinned}`);
		if (got.archived !== entry.archived)
			out.push(`"${entry.title}": archived ${got.archived}, written ${entry.archived}`);
		const want = Object.keys(entry.chat.history.messages).length;
		const have = Object.keys(got.chat.history?.messages ?? {}).length;
		if (have !== want) out.push(`"${entry.title}": ${have} messages in the tree, written ${want}`);
	}
	return out;
}

/** A message as Open WebUI stores it in a chat's `history.messages`, with only the fields compared. */
interface StoredMessage {
	parentId?: string | null;
	childrenIds?: string[];
	role?: string;
	content?: string;
}

/** A chat as `GET /chats/{id}` returns it after the import, with only the tree. */
export interface StoredChat {
	title: string;
	chat: { history?: { messages?: Record<string, StoredMessage>; currentId?: string | null } };
}

/**
 * Every way the stored chat's message tree differs from the one the file wrote: a message missing or
 * added, a changed parent, children in another order, another role or text, or another current branch.
 * Empty when Open WebUI kept every branch as written.
 */
export function treeMismatches(entry: ChatFileEntry, stored: StoredChat): string[] {
	const out: string[] = [];
	const want = entry.chat.history.messages;
	const have = stored.chat.history?.messages ?? {};
	for (const id of Object.keys(have)) if (!(id in want)) out.push(`"${entry.title}": message ${id} not in the file`);
	for (const [id, w] of Object.entries(want)) {
		const h = have[id];
		if (!h) {
			out.push(`"${entry.title}": message ${id} missing`);
			continue;
		}
		if ((h.parentId ?? null) !== w.parentId) out.push(`"${entry.title}": message ${id} parent ${h.parentId}, written ${w.parentId}`);
		if (JSON.stringify(h.childrenIds ?? []) !== JSON.stringify(w.childrenIds))
			out.push(`"${entry.title}": message ${id} children ${JSON.stringify(h.childrenIds)}, written ${JSON.stringify(w.childrenIds)}`);
		if (h.role !== w.role) out.push(`"${entry.title}": message ${id} role ${h.role}, written ${w.role}`);
		if (h.content !== w.content) out.push(`"${entry.title}": message ${id} text changed`);
	}
	const current = stored.chat.history?.currentId ?? null;
	if (current !== entry.chat.history.currentId)
		out.push(`"${entry.title}": current branch ends at ${current}, written ${entry.chat.history.currentId}`);
	return out;
}
