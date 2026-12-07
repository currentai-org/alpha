/**
 * Claude.ai's data export as the browser reads it before an upload. The ZIP handling and batching are
 * every source's (exportUpload.ts); what is Claude's is the file's name and shape.
 *
 * @remarks
 * The export (Claude's Settings → Privacy → Export data) is a ZIP holding `conversations.json`, a list
 * of conversations with `uuid`, `name`, `created_at`, `updated_at` and `chat_messages`. The server's
 * reader (server/openWebUiImport/readClaudeExport.ts) turns a batch into the importer's source.
 */
import { exportFileText } from "./exportUpload";
import { UnsupportedSourceError } from "./sourceSchema";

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
	return exportFileText(bytes, "conversations.json", "Claude");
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
