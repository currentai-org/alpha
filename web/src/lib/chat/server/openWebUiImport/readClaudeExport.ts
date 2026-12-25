/**
 * Turns Claude.ai's data export into the importer's source rows. The Open WebUI converter and writer
 * then store a person's Claude conversations unchanged.
 *
 * @remarks
 * The browser opens the export and sends its conversations in batches (shared/openWebUiImport/claudeExport.ts),
 * so this reads one batch: a JSON list of Claude conversations. A message
 * has `uuid`, `sender` (`human` or `assistant`), `created_at`, a `content` block list (with `text` as
 * the older flat form) and `attachments` whose `extracted_content` is the text Claude read from a file.
 *
 * Branches. Claude's own app keeps every branch a retry or an edit made, linked by
 * `parent_message_uuid`, with `current_leaf_message_uuid` naming the one on screen. Where the export
 * carries those pointers they become the tree; where it does not, the messages are one thread in the
 * order listed, which is all such a file holds.
 */
import { CHAT_FILE_REVISION } from "../../shared/openWebUiImport/sourceSchema";
import { parseClaudeExport } from "../../shared/openWebUiImport/claudeExport";
import { CHAT_FILE_OWNER_ID } from "./readChatFile";
import type { SourceChat, SourceData, SourceUser } from "./sourceRows";

/** Claude's parent id for a conversation's first message. */
const CLAUDE_ROOT = "00000000-0000-4000-8000-000000000000";

/** The prefix on every chat id this reader makes, so a Claude conversation never shares an import key
 *  with an Open WebUI chat of the same id. */
export const CLAUDE_CHAT_PREFIX = "claude-";

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const isoMs = (v: unknown) => {
	const t = typeof v === "string" ? Date.parse(v) : NaN;
	return Number.isFinite(t) ? t : null;
};

/** The words of one Claude message: its text blocks, then the text Claude read from each attached file.
 *  Thinking, tool calls and tool results are left out, as Open WebUI's own files leave them out. */
export function claudeMessageText(m: Record<string, unknown>): string {
	const parts: string[] = [];
	const blocks = Array.isArray(m.content) ? m.content : [];
	for (const b of blocks) {
		if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
			const t = str((b as { text?: unknown }).text);
			if (t) parts.push(t);
		}
	}
	if (!parts.length) {
		const flat = str(m.text);
		if (flat) parts.push(flat);
	}
	for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
		const text = str((a as { extracted_content?: unknown } | null)?.extracted_content)?.trim();
		if (!text) continue;
		const name = str((a as { file_name?: unknown }).file_name);
		parts.push(name ? `[Attachment: ${name}]\n${text}` : text);
	}
	return parts.join("\n\n");
}

/**
 * Reads Claude's `conversations.json` text into the importer's source, with every conversation
 * belonging to `owner`. Throws UnsupportedSourceError for a file that is not one.
 */
export function readClaudeExport(text: string, owner: { email: string; name?: string }): SourceData {
	const parsed = parseClaudeExport(text);
	const user: SourceUser = {
		id: CHAT_FILE_OWNER_ID,
		email: owner.email,
		name: owner.name ?? "",
		role: "user",
		profileImageUrl: null,
		oauth: null,
		createdAt: null,
	};
	const chats: SourceChat[] = [];
	for (const raw of parsed) {
		if (!raw || typeof raw !== "object") continue;
		const c = raw as Record<string, unknown>;
		const uuid = str(c.uuid);
		const list = (Array.isArray(c.chat_messages) ? c.chat_messages : []).filter(
			(m): m is Record<string, unknown> => Boolean(m) && typeof m === "object" && str((m as { uuid?: unknown }).uuid) !== null
		);
		// An empty conversation (opened and never written in) has nothing to bring.
		if (!uuid || !list.length) continue;
		const ids = new Set(list.map((m) => m.uuid as string));
		const pointed = list.some((m) => str(m.parent_message_uuid) !== null);
		const messages: Record<string, unknown> = {};
		let previous: string | null = null;
		for (const m of list) {
			const id = m.uuid as string;
			const parent = str(m.parent_message_uuid);
			// With pointers, a parent missing from the file (or Claude's root) starts a thread at the top;
			// without them, each message follows the one listed before it.
			const parentId = pointed ? (parent && parent !== CLAUDE_ROOT && ids.has(parent) ? parent : null) : previous;
			messages[id] = {
				id,
				parentId,
				childrenIds: [],
				role: m.sender === "human" ? "user" : m.sender === "assistant" ? "assistant" : String(m.sender ?? ""),
				content: claudeMessageText(m),
				timestamp: isoMs(m.created_at),
			};
			previous = id;
		}
		for (const m of Object.values(messages) as { id: string; parentId: string | null }[]) {
			if (m.parentId) (messages[m.parentId] as { childrenIds: string[] }).childrenIds.push(m.id);
		}
		const leaf = str(c.current_leaf_message_uuid);
		chats.push({
			id: `${CLAUDE_CHAT_PREFIX}${uuid}`,
			userId: CHAT_FILE_OWNER_ID,
			title: str(c.name) ?? "New Chat",
			blob: { history: { messages, currentId: leaf && ids.has(leaf) ? leaf : previous } },
			createdAt: isoMs(c.created_at),
			updatedAt: isoMs(c.updated_at),
			archived: false,
			pinned: false,
			folderId: null,
			tags: [],
		});
	}
	return { revision: CHAT_FILE_REVISION, users: [user], chats, messageRows: new Map(), files: [], tags: [], folders: [], memories: [], notes: [], shares: [] };
}
