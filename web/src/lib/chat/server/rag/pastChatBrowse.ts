/**
 * Two tools beside search_past_chats: list the person's earlier chats by date, and read a stretch of
 * one. Keyword search alone cannot answer "what did we decide last Tuesday" (a passage carries no
 * date) or reach a revision deep in a long chat (the chat's opening outranks it).
 *
 * The native tool kit offers them to the same signed-in owner search_past_chats serves, and reads
 * through readPastChats for that owner, so a chat id that is not one of theirs is simply not found: no
 * id the model writes reaches another account. Everything here is pure over chats already read.
 */
import { base } from "$lib/chat/paths";
import type { RagSource } from "$lib/chat/types/Rag";
import type { PastChat } from "../db/pastChats";
import { toSnippet } from "./parseDoc";

/** Chats one list_chats call names, newest first. */
const LIST_LIMIT = 25;
/** Messages one read_chat_window call returns. */
export const WINDOW_MAX = 20;
/** Characters of one message in a window; a pasted document's opening is enough to recognise it. */
const WINDOW_MESSAGE_CHARS = 1500;

export const LIST_CHATS_TOOL = {
	type: "function",
	function: {
		name: "list_chats",
		description:
			"List the person's own earlier conversations with you, newest first: id, date, title and message count. Use to find a chat by when it happened (yesterday, last Tuesday, two weeks ago) or to see which chats exist on a topic, then read one with read_chat_window.",
		parameters: {
			type: "object",
			properties: {
				since: { type: "string", description: "Earliest date to include, YYYY-MM-DD." },
				until: { type: "string", description: "Latest date to include, YYYY-MM-DD." },
				title_contains: { type: "string", description: "Only chats whose title contains this text." },
			},
			additionalProperties: false,
		},
	},
} as const;

export const READ_CHAT_WINDOW_TOOL = {
	type: "function",
	function: {
		name: "read_chat_window",
		description: `Read messages from one of the person's earlier conversations, by its id from list_chats or a search result's link. Messages are numbered from 1; give a range, or leave it out to read the last ${WINDOW_MAX}. A search passage can come from a chat's opening while a later message changed it: before answering what was finally decided, chosen or named, read that chat's last messages.`,
		parameters: {
			type: "object",
			properties: {
				chat_id: { type: "string", description: "The chat's id." },
				from_message: { type: "integer", description: "First message to read, from 1." },
				to_message: { type: "integer", description: "Last message to read." },
			},
			required: ["chat_id"],
			additionalProperties: false,
		},
	},
} as const;

const dateIn = (d: Date, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const weekdayIn = (d: Date, zone: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long" }).format(d);

export function toolArgs(call: { arguments: string }): Record<string, unknown> {
	try {
		const v: unknown = JSON.parse(call.arguments || "{}");
		return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** list_chats over chats already read for one owner. Pure. */
export function listChats(chats: readonly PastChat[], a: Record<string, unknown>, zone = "UTC"): string {
	const since = str(a.since);
	const until = str(a.until);
	const title = str(a.title_contains).toLowerCase();
	const hits = chats.filter((c) => {
		const day = dateIn(c.updatedAt, zone);
		if (isDay(since) && day < since) return false;
		if (isDay(until) && day > until) return false;
		return !title || c.title.toLowerCase().includes(title);
	});
	if (!hits.length) return "No earlier chat of theirs matches. Say so, and do not guess what they said.";
	const lines = hits
		.slice(0, LIST_LIMIT)
		.map((c) => `${c.id} · ${weekdayIn(c.updatedAt, zone)} ${dateIn(c.updatedAt, zone)} · ${c.title || "Untitled chat"} · ${c.messages.length} messages`);
	const more = hits.length > LIST_LIMIT ? `\n(${hits.length - LIST_LIMIT} older matching chats not shown; narrow the dates.)` : "";
	return `The person's earlier chats, newest first, dated by their last message:\n${lines.join("\n")}${more}`;
}

/** One read_chat_window call's answer: the chat, the clamped range and the numbered messages. */
export interface ChatWindow {
	chat: PastChat;
	from: number;
	to: number;
	text: string;
}

/** read_chat_window's range over chats already read for one owner. Undefined for an id not among them. */
export function chatWindow(chats: readonly PastChat[], a: Record<string, unknown>, zone = "UTC"): ChatWindow | undefined {
	const id = str(a.chat_id).split("/").pop() ?? "";
	const chat = chats.find((c) => c.id === id);
	if (!chat) return undefined;
	const total = chat.messages.length;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : undefined);
	let from = num(a.from_message);
	let to = num(a.to_message);
	if (from === undefined && to === undefined) from = Math.max(1, total - WINDOW_MAX + 1);
	from = Math.min(Math.max(1, from ?? (to ?? total) - WINDOW_MAX + 1), Math.max(1, total));
	to = Math.min(total, Math.max(from, to ?? from + WINDOW_MAX - 1), from + WINDOW_MAX - 1);
	const lines = chat.messages.slice(from - 1, to).map((m, i) => {
		const who = m.from === "user" ? "You wrote" : "Alpha answered";
		const text = m.content.length > WINDOW_MESSAGE_CHARS ? `${m.content.slice(0, WINDOW_MESSAGE_CHARS)}…` : m.content;
		return `#${from + i} ${who}: ${text}`;
	});
	const heading = `"${chat.title || "Untitled chat"}" (${weekdayIn(chat.updatedAt, zone)} ${dateIn(chat.updatedAt, zone)}), messages ${from}-${to} of ${total}. What Alpha answered then may have been wrong.`;
	return { chat, from, to, text: `${heading}\n\n${lines.join("\n\n")}` };
}

export const NO_SUCH_CHAT = "No earlier chat of theirs has that id. Use an id from list_chats.";

/** read_chat_window's text over chats already read for one owner. Pure. */
export function readChatWindow(chats: readonly PastChat[], a: Record<string, unknown>, zone = "UTC"): string {
	return chatWindow(chats, a, zone)?.text ?? NO_SUCH_CHAT;
}

/** A window as a numbered source under the answer, like a search_past_chats passage. */
export function chatWindowSource(w: ChatWindow): Omit<RagSource, "n"> {
	const last = w.chat.messages[w.to - 1];
	const who = last?.from === "user" ? "You wrote" : "Alpha answered";
	return {
		title: w.chat.title || "Untitled chat",
		url: `${base}/conversation/${w.chat.id}`,
		snippet: `Messages ${w.from}-${w.to}. ${who}: ${toSnippet(last?.content ?? "", 600)}`,
		engine: "PastChat",
		sourceDate: w.chat.updatedAt.toISOString(),
	};
}
