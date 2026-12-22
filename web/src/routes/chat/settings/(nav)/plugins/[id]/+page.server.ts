import { error, fail, redirect } from "@sveltejs/kit";
import { base, mcpConnectPath } from "$lib/chat/paths";
import { loadCatalog } from "$lib/chat/server/plugins/catalog";
import { manifestDigest } from "$lib/chat/server/plugins/catalogFormat";
import { installedPluginsFor, installPlugin, installReview, pluginsEnabled, uninstallPlugin } from "$lib/chat/server/plugins/plugins";
import type { Actions, PageServerLoad } from "./$types";

// One plugin: who publishes it, what it adds, what it asks for, and installing or uninstalling it. The
// same gate as the list, so a visitor who has the URL anyway lands on Settings.
function owner(locals: App.Locals): string {
	const id = locals.user?._id?.toString();
	if (!id || !pluginsEnabled()) redirect(302, `${base}/settings`);
	return id;
}

async function listed(id: string) {
	const result = await loadCatalog();
	return result.ok ? result.catalog.plugins.find((p) => p.id === id) : undefined;
}

export const load: PageServerLoad = async ({ locals, params }) => {
	const userId = owner(locals);
	const mine = (await installedPluginsFor(userId)).find((p) => p.manifest.id === params.id);
	const inCatalog = await listed(params.id);
	// An installed plugin is described as it was installed, not as the catalog has it now.
	const plugin = mine?.manifest ?? inCatalog;
	if (!plugin) error(404, "No such plugin");
	return {
		plugin: { ...plugin, mcpServers: plugin.mcpServers.map((s) => ({ ...s, host: new URL(s.url).host })) },
		digest: manifestDigest(plugin),
		review: mine ? null : await installReview(userId, plugin),
		installed: mine
			? {
					skills: mine.skills,
					missing: mine.missing,
					servers: mine.servers.map((s) => ({ ...s, connectHref: mcpConnectPath(s.id) })),
					// Plugins don't update on their own; the page says when the catalog has another version.
					newVersion: inCatalog && inCatalog.version !== plugin.version ? inCatalog.version : null,
				}
			: null,
	};
};

export const actions: Actions = {
	install: async ({ locals, params, request }) => {
		const userId = owner(locals);
		const plugin = await listed(params.id);
		if (!plugin) return fail(404, { message: "The catalog no longer lists this plugin." });
		// Only what the person reviewed is installed: the review sends back the digest it showed.
		if ((await request.formData()).get("digest") !== manifestDigest(plugin))
			return fail(409, { message: "This plugin changed in the catalog since you opened it. Nothing was installed. Look at what it adds again." });
		const done = await installPlugin(userId, plugin);
		if (!done.ok) return fail(400, { message: done.error });
		return { installed: true };
	},
	uninstall: async ({ locals, params }) => {
		if (!(await uninstallPlugin(owner(locals), params.id))) return fail(404, { message: "This plugin is already uninstalled." });
		return { uninstalled: true };
	},
};
