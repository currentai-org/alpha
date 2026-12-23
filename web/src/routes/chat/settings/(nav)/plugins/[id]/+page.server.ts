import { error, fail, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { relatedListings, type InstalledSummary } from "$lib/chat/plugins/listing";
import { serverFetchFor } from "$lib/chat/server/mcp/userServers";
import { loadCatalog, loadPlugin } from "$lib/chat/server/plugins/catalog";
import { checkServer, installedPluginsFor, installPlugin, pluginsEnabled, saveServerToken, summaryOf, uninstallPlugin } from "$lib/chat/server/plugins/plugins";
import { categoryTitles, pluginView } from "$lib/chat/server/plugins/view";
import { resolveFaultInjection } from "$lib/chat/server/textGeneration/faultInjection";
import type { Actions, PageServerLoad } from "./$types";

// One plugin: who publishes it, what it adds, what it asks for, and installing, finishing or uninstalling
// it. The same gate as the list, so a visitor who has the URL anyway lands on Settings.
function owner(locals: App.Locals): string {
	const id = locals.user?._id?.toString();
	if (!id || !pluginsEnabled()) redirect(302, `${base}/settings`);
	return id;
}

export const load: PageServerLoad = async ({ locals, params, depends }) => {
	depends("chat:plugins");
	const userId = owner(locals);
	const view = await pluginView(userId, params.id);
	if (!view) error(404, "No such plugin");
	const result = await loadCatalog();
	const all = result.ok ? [...result.catalog.plugins.values()].map((p) => p.listing) : [];
	return {
		settingsWide: true,
		settingsSubpage: { label: view.listing.displayName, parentHref: `${base}/settings/plugins`, ownTitle: true },
		...view,
		categoryTitles: await categoryTitles(),
		related: relatedListings(all, view.listing),
		allInstalled: (await installedPluginsFor(userId)).map(summaryOf),
	};
};

/** What the plugin's button says now, for the page that sent the action. */
async function summary(userId: string, id: string): Promise<InstalledSummary | null> {
	const mine = (await installedPluginsFor(userId)).find((p) => p.manifest.id === id);
	return mine ? summaryOf(mine) : null;
}

export const actions: Actions = {
	install: async ({ locals, params, request }) => {
		const userId = owner(locals);
		const found = await loadPlugin(params.id);
		if (!found.ok) return fail(404, { message: found.error });
		const reviewed = String((await request.formData()).get("digest") ?? "");
		const done = await installPlugin(userId, found.manifest, { reviewed, fetchFor: serverFetchFor(await resolveFaultInjection(request)) });
		if (!done.ok) return fail(400, { message: done.error });
		return { installed: await summary(userId, params.id) };
	},
	token: async ({ locals, params, request }) => {
		const userId = owner(locals);
		const form = await request.formData();
		// The token is never sent back, even on a refusal.
		const done = await saveServerToken(userId, params.id, String(form.get("server") ?? ""), String(form.get("token") ?? ""), serverFetchFor(await resolveFaultInjection(request))).catch(() => ({
			ok: false as const,
			error: "The service didn't answer, so the token wasn't checked or saved. Try again.",
		}));
		if (!done.ok) return fail(400, { message: done.error });
		return { installed: await summary(userId, params.id) };
	},
	check: async ({ locals, params, request }) => {
		const userId = owner(locals);
		const done = await checkServer(userId, params.id, String((await request.formData()).get("server") ?? ""), serverFetchFor(await resolveFaultInjection(request)));
		if (!done.ok) return fail(400, { message: done.error });
		return { installed: await summary(userId, params.id) };
	},
	uninstall: async ({ locals, params }) => {
		if (!(await uninstallPlugin(owner(locals), params.id))) return fail(404, { message: "This plugin is already uninstalled." });
		return { uninstalled: true };
	},
};
