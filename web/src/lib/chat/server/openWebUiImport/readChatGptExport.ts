/**
 * Turns ChatGPT's data export into the importer's source rows. The Open WebUI converter and writer then
 * store a person's ChatGPT conversations with every branch ChatGPT kept.
 *
 * @remarks
 * The browser opens the export, lets the person untick conversations and remove details, and sends what
 * is left in batches (shared/openWebUiImport/chatgptExport.ts), so this reads one batch: a JSON list of
 * ChatGPT conversations.
 *
 * ChatGPT already keeps a tree: `mapping` holds every node with its `parent` and `children`, an edited
 * question or a regenerated answer being a second child of the same parent, and `current_node` names the
 * leaf on screen. Nodes a person never saw as a turn (the empty root, system and tool messages, an
 * assistant call addressed to a tool, reasoning summaries, hidden context) are left out, and each kept
 * node hangs from its nearest kept ancestor, so leaving one out never cuts a branch off.
 */
import { CHAT_FILE_REVISION } from "../../shared/openWebUiImport/sourceSchema";
import { chatgptConversationId, chatgptTurn, parseChatGptExport } from "../../shared/openWebUiImport/chatgptExport";
import { CHAT_FILE_OWNER_ID } from "./readChatFile";
import type { SourceChat, SourceData, SourceUser } from "./sourceRows";

/** The prefix on every chat id this reader makes, so a ChatGPT conversation never shares an import key
 *  with an Open WebUI or Claude chat of the same id. */
export const CHATGPT_CHAT_PREFIX = "chatgpt-";

type Node = { parent?: unknown; children?: unknown; message?: unknown };
const secondsToMs = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) : null);

/**
 * Reads ChatGPT's `conversations.json` text into the importer's source, with every conversation
 * belonging to `owner`. Throws UnsupportedSourceError for a file that is not one.
 */
export function readChatGptExport(text: string, owner: { email: string; name?: string }): SourceData {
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
	for (const c of parseChatGptExport(text)) {
		const id = chatgptConversationId(c);
		if (!id) continue;
		const mapping = c.mapping as Record<string, Node>;
		const messages: Record<string, { id: string; parentId: string | null; childrenIds: string[]; role: string; content: string; timestamp: number | null }> = {};
		for (const [key, node] of Object.entries(mapping)) {
			const turn = chatgptTurn(node);
			if (turn) messages[key] = { id: key, parentId: null, childrenIds: [], ...turn };
		}
		// An empty conversation, or one with only system or tool nodes, has nothing to bring.
		const kept = Object.keys(messages);
		if (!kept.length) continue;

		/** The node itself if kept, else its nearest kept ancestor. A parent loop or a missing node ends the walk.
		 *  Remembered for every node a walk passes, so a long run of dropped nodes is walked once. */
		const nearestKept = new Map<string, string | null>();
		const keptAt = (start: unknown): string | null => {
			const seen = new Set<string>();
			const path: string[] = [];
			let at = typeof start === "string" ? start : null;
			let found: string | null = null;
			while (at !== null && !seen.has(at)) {
				if (messages[at]) {
					found = at;
					break;
				}
				if (nearestKept.has(at)) {
					found = nearestKept.get(at)!;
					break;
				}
				seen.add(at);
				path.push(at);
				const parent = mapping[at]?.parent;
				at = typeof parent === "string" ? parent : null;
			}
			for (const p of path) nearestKept.set(p, found);
			return found;
		};
		for (const key of kept) messages[key].parentId = keptAt(mapping[key]?.parent);
		// Children in ChatGPT's own order: walk the tree from each root and list kept nodes as they come.
		const order: string[] = [];
		const walked = new Set<string>();
		// An explicit stack rather than recursion: a conversation can be a chain thousands of nodes long.
		const walk = (root: string) => {
			const stack = [root];
			while (stack.length) {
				const key = stack.pop()!;
				if (walked.has(key)) continue;
				walked.add(key);
				if (messages[key]) order.push(key);
				const children = mapping[key]?.children;
				const next = (Array.isArray(children) ? children : []).filter((child): child is string => typeof child === "string" && Boolean(mapping[child]));
				for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
			}
		};
		for (const [key, node] of Object.entries(mapping)) if (typeof node?.parent !== "string" || !mapping[node.parent]) walk(key);
		for (const key of kept) if (!walked.has(key)) order.push(key);
		for (const key of order) {
			const parent = messages[key].parentId;
			if (parent) messages[parent].childrenIds.push(key);
		}

		const leaf = keptAt(c.current_node);
		chats.push({
			id: `${CHATGPT_CHAT_PREFIX}${id}`,
			userId: CHAT_FILE_OWNER_ID,
			title: typeof c.title === "string" && c.title !== "" ? c.title : "New Chat",
			blob: { history: { messages, currentId: leaf ?? order[order.length - 1] } },
			createdAt: secondsToMs(c.create_time),
			updatedAt: secondsToMs(c.update_time),
			archived: false,
			pinned: false,
			folderId: null,
			tags: [],
		});
	}
	return { revision: CHAT_FILE_REVISION, users: [user], chats, messageRows: new Map(), files: [], tags: [], folders: [], memories: [], notes: [], shares: [] };
}
