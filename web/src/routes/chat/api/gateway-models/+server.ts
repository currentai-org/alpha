import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { gatewayUsesSignIn } from "$lib/chat/server/gatewaySignIn";
import { isSelectableModel } from "$lib/chat/server/models";
import { gatewayProblemNow } from "$lib/chat/server/personModels";
import { requestModels } from "$lib/chat/server/requestModels";
import type { RequestHandler } from "./$types";

/** The ids the gateway lists for the person asking, and why it won't answer them if it won't. An open page
 *  polls this to notice a change (utils/modelsFresh.ts). There is nothing to poll with the setting off. */
export const GET: RequestHandler = async () => {
	if (!gatewayUsesSignIn()) error(404, "Not found");
	// Their token as of now, so a window nobody is typing in also learns that the sign-in has ended.
	const problem = await gatewayProblemNow();
	return json(
		{ problem: problem ?? null, models: requestModels().filter(isSelectableModel).map((m) => m.id) },
		{ headers: { "cache-control": "private, no-store" } }
	);
};
