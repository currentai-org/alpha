import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { loadCatalog } from "$lib/chat/server/plugins/catalog";
import { pluginsEnabled } from "$lib/chat/server/plugins/plugins";

// Every plugin's index row, for the Plugins page to search in the browser as a person types. The same for
// everyone, but only a signed-in person has the page, so only their own browser may keep it.
export async function GET({ locals }) {
	if (!pluginsEnabled() || !locals.user) error(404, "Not found");
	const result = await loadCatalog();
	if (!result.ok) error(503, result.error);
	return json({ plugins: [...result.catalog.plugins.values()].map((p) => p.listing) }, { headers: { "Cache-Control": "private, max-age=300" } });
}
