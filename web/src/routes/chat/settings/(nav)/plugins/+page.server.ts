import { redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { loadCatalog } from "$lib/chat/server/plugins/catalog";
import { installedPluginsFor, pluginsEnabled } from "$lib/chat/server/plugins/plugins";
import type { PageServerLoad } from "./$types";

// Settings → Plugins: the catalog, and which of its plugins this person installed. One the catalog no
// longer lists stays here while it is installed, so it can always be uninstalled.
export const load: PageServerLoad = async ({ locals }) => {
	const userId = locals.user?._id?.toString();
	if (!userId || !pluginsEnabled()) redirect(302, `${base}/settings`);
	const [result, installed] = [await loadCatalog(), await installedPluginsFor(userId)];
	const listed = result.ok ? result.catalog.plugins : [];
	const dropped = installed.map((p) => p.manifest).filter((m) => !listed.some((p) => p.id === m.id));
	return {
		catalog: result.ok ? { displayName: result.catalog.displayName, description: result.catalog.description ?? null, skipped: result.catalog.skipped } : null,
		error: result.ok ? null : result.error,
		plugins: [...listed, ...dropped].map((p) => {
			const mine = installed.find((i) => i.manifest.id === p.id);
			return {
				id: p.id,
				displayName: p.displayName,
				description: p.description,
				publisher: p.publisher.name,
				categories: p.categories,
				installed: Boolean(mine),
				needsSignIn: Boolean(mine?.servers.some((s) => s.signIn)),
			};
		}),
	};
};
