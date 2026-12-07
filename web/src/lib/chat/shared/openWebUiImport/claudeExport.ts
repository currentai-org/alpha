/**
 * Claude.ai's data export as the browser reads it before an upload: the ZIP opened, `conversations.json`
 * parsed, and the conversations cut into batches that each fit one request.
 *
 * @remarks
 * The export (Claude's Settings → Privacy → Export data) is a ZIP holding `conversations.json`, a list
 * of conversations with `uuid`, `name`, `created_at`, `updated_at` and `chat_messages`. The server's
 * reader (server/openWebUiImport/readClaudeExport.ts) turns a batch into the importer's source.
 */
import { unzipSync, strFromU8 } from "fflate";
import { UnsupportedSourceError } from "./sourceSchema";

/** The most `conversations.json` may hold once unzipped, so a small ZIP cannot expand past memory. */
export const MAX_CONVERSATIONS_BYTES = 256 * 1024 * 1024;

/** One Claude conversation as the export holds it. Only the fields the reader checks are named. */
export type ClaudeConversation = Record<string, unknown> & { uuid: string; chat_messages: unknown[] };

/** Whether `entry` is a conversation from Claude's conversations.json. */
export function isClaudeConversation(entry: unknown): entry is ClaudeConversation {
	return (
		Boolean(entry) &&
		typeof entry === "object" &&
		typeof (entry as { uuid?: unknown }).uuid === "string" &&
		Array.isArray((entry as { chat_messages?: unknown }).chat_messages)
	);
}

/** The text of `conversations.json`, from the export's ZIP or from the file on its own. */
export function claudeExportText(bytes: Uint8Array): string {
	// A ZIP starts "PK\x03\x04".
	if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
		let files: Record<string, Uint8Array>;
		let tooBig = false;
		try {
			files = unzipSync(bytes, {
				filter: (f) => {
					if (f.name !== "conversations.json" && !f.name.endsWith("/conversations.json")) return false;
					if (f.originalSize > MAX_CONVERSATIONS_BYTES) tooBig = true;
					return !tooBig;
				},
			});
		} catch {
			throw new UnsupportedSourceError("not a Claude export: the ZIP could not be read");
		}
		if (tooBig) throw new UnsupportedSourceError("the export's conversations.json is too large to read in a browser tab");
		const found = Object.values(files)[0];
		if (!found) throw new UnsupportedSourceError("not a Claude export: the ZIP holds no conversations.json");
		return strFromU8(found);
	}
	return strFromU8(bytes);
}

/** The conversations in Claude's conversations.json text. Throws UnsupportedSourceError for any other file. */
export function parseClaudeExport(text: string): ClaudeConversation[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new UnsupportedSourceError("not a Claude export: the file is not JSON");
	}
	if (!Array.isArray(parsed) || !parsed.some(isClaudeConversation)) {
		throw new UnsupportedSourceError("not a Claude export: expected a list of conversations with chat_messages");
	}
	return parsed.filter(isClaudeConversation);
}

/**
 * Cuts `conversations` into batches whose JSON fits in `maxBytes`, in order. A conversation too large to
 * fit on its own is returned in `tooLarge` rather than sent.
 */
export function batchClaudeConversations(
	conversations: ClaudeConversation[],
	maxBytes: number
): { batches: ClaudeConversation[][]; tooLarge: ClaudeConversation[] } {
	const encoder = new TextEncoder();
	const batches: ClaudeConversation[][] = [];
	const tooLarge: ClaudeConversation[] = [];
	let current: ClaudeConversation[] = [];
	// "[]" plus a comma between entries.
	let size = 2;
	for (const c of conversations) {
		const bytes = encoder.encode(JSON.stringify(c)).length;
		if (bytes + 2 > maxBytes) {
			tooLarge.push(c);
			continue;
		}
		if (current.length && size + 1 + bytes > maxBytes) {
			batches.push(current);
			current = [];
			size = 2;
		}
		size += (current.length ? 1 : 0) + bytes;
		current.push(c);
	}
	if (current.length) batches.push(current);
	return { batches, tooLarge };
}
