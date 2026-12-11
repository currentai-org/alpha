import { error, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { importedConversationId } from "$lib/chat/server/openWebUiImport/oldLinks";
import type { PageServerLoad } from "./$types";

// Open WebUI's address for a chat, kept working after its install was imported into Alpha: sends the
// signed-in person to the conversation their own chat became. Signed out, someone else's chat, or an id
// no import mapped all get the same 404, so the page never says whether the id exists for anyone else.
export const load: PageServerLoad = async ({ params, locals, setHeaders }) => {
	// Where it goes depends on who asks, so neither the redirect nor the 404 is cached anywhere.
	setHeaders({ "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" });
	const userId = locals.user?._id?.toString();
	const conversationId = userId ? await importedConversationId(userId, params.chatId) : null;
	if (!conversationId) error(404, "Not found");
	redirect(302, `${base}/conversation/${conversationId}`);
};
