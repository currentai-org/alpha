import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { pluginsEnabled } from "$lib/chat/server/plugins/plugins";
import { pluginView } from "$lib/chat/server/plugins/view";

// One plugin as this person would get it, for the review Get opens on a card without leaving the page.
export async function GET({ locals, params }) {
	const userId = locals.user?._id?.toString();
	if (!pluginsEnabled() || !userId) error(404, "Not found");
	const view = await pluginView(userId, params.id);
	if (!view) error(404, "The catalog no longer lists this plugin.");
	return json(view, { headers: { "Cache-Control": "private, no-store" } });
}
