import { error } from "@sveltejs/kit";
import { loadIcon } from "$lib/chat/server/plugins/catalog";
import { pluginsEnabled } from "$lib/chat/server/plugins/plugins";

// A plugin's icon, read from the catalog by this server so the browser asks no other host for it. An SVG
// opened on its own could run script on this origin, which the sandbox and the empty policy rule out.
export async function GET({ locals, params }) {
	if (!pluginsEnabled() || !locals.user) error(404, "Not found");
	const icon = await loadIcon(params.id);
	if (!icon) error(404, "Not found");
	return new Response(icon.bytes, {
		headers: {
			"Content-Type": icon.type,
			"Cache-Control": "private, max-age=86400",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
