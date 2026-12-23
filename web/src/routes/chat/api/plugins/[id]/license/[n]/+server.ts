import { error } from "@sveltejs/kit";
import { licenseText, pluginsEnabled } from "$lib/chat/server/plugins/plugins";

// The words of a licence a plugin's credit names. Whatever the file holds, it is only ever shown as text.
export async function GET({ locals, params }) {
	const userId = locals.user?._id?.toString();
	if (!pluginsEnabled() || !userId || !/^\d{1,2}$/.test(params.n)) error(404, "Not found");
	const text = await licenseText(userId, params.id, Number(params.n));
	if (text === null) error(404, "This licence didn't load. Try again in a minute.");
	return new Response(text, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "private, no-store",
			"Content-Security-Policy": "default-src 'none'; sandbox",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
