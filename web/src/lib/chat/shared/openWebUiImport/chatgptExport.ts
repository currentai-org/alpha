/**
 * ChatGPT's data export as the browser reads it before an upload: the file's shape, the list a person
 * ticks conversations from, and the details they remove before anything is sent. The ZIP handling and
 * batching are every source's (exportUpload.ts).
 *
 * @remarks
 * The export (ChatGPT's Settings → Data controls → Export data) is a ZIP holding `conversations.json`, a
 * list of conversations. Each has `title`, `create_time` and `update_time` in Unix seconds, a `mapping`
 * from node id to `{ id, message, parent, children }`, and `current_node`, the leaf ChatGPT showed. The
 * server's reader (server/openWebUiImport/readChatGptExport.ts) turns a batch into the importer's source.
 *
 * Removal runs here, in the browser, so a detail the person marks never leaves their machine.
 */
import { exportFileText } from "./exportUpload";
import { UnsupportedSourceError } from "./sourceSchema";

/** One ChatGPT conversation as the export holds it. Only the fields the reader checks are named. */
export type ChatGptConversation = Record<string, unknown> & { mapping: Record<string, unknown> };

/** What a removed detail is replaced with. */
export const REMOVED_DETAIL = "[removed]";

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Content types that are a turn's words. Code sent to a tool, its output, and reasoning summaries are
 *  left out, as Open WebUI's own files leave out tool calls. */
const TEXT_CONTENT = new Set(["text", "multimodal_text"]);

const secondsToMs = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) : null);

/** The role and words of a node a person saw as a turn, or null for any other node. */
export function chatgptTurn(node: unknown): { role: "user" | "assistant"; content: string; timestamp: number | null } | null {
	if (!isObject(node) || !isObject(node.message)) return null;
	const m = node.message;
	const role = isObject(m.author) ? m.author.role : null;
	if (role !== "user" && role !== "assistant") return null;
	if (typeof m.recipient === "string" && m.recipient !== "all") return null;
	if (isObject(m.metadata) && m.metadata.is_visually_hidden_from_conversation === true) return null;
	const content = isObject(m.content) ? m.content : null;
	const type = content?.content_type;
	if (typeof type === "string" && !TEXT_CONTENT.has(type)) return null;
	const rawParts = content?.parts;
	const flat = content?.text;
	const parts = Array.isArray(rawParts)
		? rawParts.filter((p): p is string => typeof p === "string")
		: typeof flat === "string"
			? [flat]
			: [];
	const text = parts.join("\n\n").trim();
	if (!text) return null;
	return { role, content: text, timestamp: secondsToMs(m.create_time) };
}

/** Whether `entry` is a conversation from ChatGPT's conversations.json. A project or folder entry has no
 *  `mapping` and is not one. */
export function isChatGptConversation(entry: unknown): entry is ChatGptConversation {
	return isObject(entry) && isObject(entry.mapping);
}

/** The text of `conversations.json`, from the export's ZIP or from the file on its own. */
export function chatgptExportText(bytes: Uint8Array): string {
	return exportFileText(bytes, "conversations.json", "ChatGPT");
}

/** The conversations in ChatGPT's conversations.json text. Throws UnsupportedSourceError for any other file. */
export function parseChatGptExport(text: string): ChatGptConversation[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new UnsupportedSourceError("not a ChatGPT export: the file is not JSON");
	}
	if (!Array.isArray(parsed) || !parsed.some(isChatGptConversation)) {
		throw new UnsupportedSourceError("not a ChatGPT export: expected a list of conversations with a mapping");
	}
	return parsed.filter(isChatGptConversation);
}

/** A conversation's id: `conversation_id` in newer exports, `id` in older ones. */
export function chatgptConversationId(c: ChatGptConversation): string | null {
	for (const v of [c.conversation_id, c.id]) if (typeof v === "string" && v !== "") return v;
	return null;
}

/** The text parts of a node's message, or an empty list for a node with none. */
function textParts(node: unknown): string[] {
	const content = isObject(node) && isObject(node.message) ? node.message.content : null;
	if (!isObject(content)) return [];
	if (Array.isArray(content.parts)) return content.parts.filter((p): p is string => typeof p === "string");
	return typeof content.text === "string" ? [content.text] : [];
}

/** What the picker lists for one conversation: its id, title (empty when ChatGPT gave none; the page shows its own word), when it was last changed (ms) and how
 *  many messages hold any text. */
export interface ChatGptSummary {
	id: string;
	title: string;
	updatedAt: number | null;
	messages: number;
}

export function summarizeChatGpt(c: ChatGptConversation): ChatGptSummary | null {
	const id = chatgptConversationId(c);
	if (!id) return null;
	const messages = Object.values(c.mapping).filter((n) => chatgptTurn(n) !== null).length;
	const t = typeof c.update_time === "number" ? c.update_time : typeof c.create_time === "number" ? c.create_time : null;
	return { id, title: typeof c.title === "string" ? c.title : "", updatedAt: t === null ? null : t * 1000, messages };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One pattern matching every detail, longest first so "Ada Lovelace" is removed whole before "Ada",
 *  ignoring case. Null when there is nothing to remove. */
function detailPattern(details: string[]): RegExp | null {
	const terms = [...new Set(details.map((d) => d.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
	return terms.length ? new RegExp(terms.map(escapeRegExp).join("|"), "gi") : null;
}

/** How many times each detail appears across `conversations`' titles and message text, ignoring case,
 *  so a person sees what a removal will touch before they import. */
export function countDetails(conversations: ChatGptConversation[], details: string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const d of details) {
		const pattern = detailPattern([d]);
		if (!pattern) continue;
		let n = 0;
		for (const c of conversations) {
			if (typeof c.title === "string") n += c.title.match(pattern)?.length ?? 0;
			for (const node of Object.values(c.mapping)) for (const p of textParts(node)) n += p.match(pattern)?.length ?? 0;
		}
		counts.set(d, n);
	}
	return counts;
}

/**
 * What the browser sends for one conversation: only the fields the server's reader uses, with every
 * detail replaced by REMOVED_DETAIL in the title and in each message's text. Everything else the export
 * carries (metadata, image pointers, custom instructions on hidden messages) stays on the person's machine,
 * so a removed detail cannot travel in a field the reader ignores.
 */
export function prepareChatGpt(c: ChatGptConversation, details: string[]): ChatGptConversation {
	const pattern = detailPattern(details);
	const scrub = (s: string) => (pattern ? s.replace(pattern, REMOVED_DETAIL) : s);
	const mapping: Record<string, unknown> = {};
	for (const [key, node] of Object.entries(c.mapping)) {
		if (!isObject(node)) continue;
		const m = isObject(node.message) ? node.message : null;
		const author = m && isObject(m.author) ? m.author : null;
		const metadata = m && isObject(m.metadata) ? m.metadata : null;
		const content = m && isObject(m.content) ? m.content : null;
		mapping[key] = {
			id: typeof node.id === "string" ? node.id : key,
			parent: typeof node.parent === "string" ? node.parent : null,
			children: Array.isArray(node.children) ? node.children.filter((k) => typeof k === "string") : [],
			message: m && {
				author: { role: typeof author?.role === "string" ? author.role : null },
				recipient: typeof m.recipient === "string" ? m.recipient : null,
				create_time: typeof m.create_time === "number" ? m.create_time : null,
				content: { content_type: typeof content?.content_type === "string" ? content.content_type : null, parts: textParts(node).map(scrub) },
				metadata: { is_visually_hidden_from_conversation: metadata?.is_visually_hidden_from_conversation === true },
			},
		};
	}
	return {
		id: chatgptConversationId(c),
		title: typeof c.title === "string" ? scrub(c.title) : null,
		create_time: typeof c.create_time === "number" ? c.create_time : null,
		update_time: typeof c.update_time === "number" ? c.update_time : null,
		current_node: typeof c.current_node === "string" ? c.current_node : null,
		mapping,
	};
}
