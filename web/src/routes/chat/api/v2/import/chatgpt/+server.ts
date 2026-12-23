import { error, type RequestHandler } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { chatgptImportEnabled, requireExportUser } from "$lib/chat/server/dataPortability";
import { requestDefaultModel } from "$lib/chat/server/requestModels";
import { logger } from "$lib/chat/server/logger";
import { runImport } from "$lib/chat/server/openWebUiImport/importer";
import { readChatGptExport } from "$lib/chat/server/openWebUiImport/readChatGptExport";
import { UnsupportedSourceError } from "$lib/chat/shared/openWebUiImport/sourceSchema";

// One batch of a person's own ChatGPT conversations, written into the signed-in account by the Open WebUI
// importer. The account page opens the export in the browser, where the person unticks conversations and
// removes details, and sends what is left here in batches that fit one request body
// (shared/openWebUiImport/chatgptExport.ts). A conversation imported before is matched by its
// ChatGPT id, so uploading a newer export adds what changed and duplicates nothing.

export const POST: RequestHandler = async ({ locals, request }) => {
	const user = requireExportUser(locals.user);
	if (!chatgptImportEnabled()) error(404, "Not found");

	const t0 = Date.now();
	const text = await request.text();
	let source;
	try {
		source = readChatGptExport(text, { email: user.email ?? "", name: user.name });
	} catch (e) {
		if (e instanceof UnsupportedSourceError) error(400, e.message);
		throw e;
	}
	const report = await runImport(source, { model: requestDefaultModel().id, owner: user._id });
	const r = report.users[0];
	const body = {
		conversations: r.conversations.in,
		imported: r.conversations.imported,
		updated: r.conversations.updated,
		unchanged: r.conversations.unchanged,
		skipped: r.conversations.skipped.length,
		messages: r.messages.stored,
		split: r.split.length,
		refused: r.sealRefused ?? null,
	};
	// Counts only: the conversations' words and titles never reach the log.
	logger.info({ leg: "chatgpt-import", ms: Date.now() - t0, bytes: text.length, ...body, refused: Boolean(body.refused) }, "[import] chatgpt export batch");
	return json(body);
};
