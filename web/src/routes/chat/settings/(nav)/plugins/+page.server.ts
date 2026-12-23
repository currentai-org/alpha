import { redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { PLUGINS_PER_PAGE, searchListings, type PluginListing } from "$lib/chat/plugins/listing";
import { loadCatalog } from "$lib/chat/server/plugins/catalog";
import { listingOf } from "$lib/chat/server/plugins/catalogFormat";
import { installedPluginsFor, pluginsEnabled, summaryOf } from "$lib/chat/server/plugins/plugins";
import type { PageServerLoad } from "./$types";

/** Plugins a shelf shows before "See all". */
const SHELF_LENGTH = 12;
/** Fewer than this and the home page is one shelf of everything. */
const SMALL_CATALOG = 12;

// Settings → Plugins. One address, three views: the storefront, a list (?q, ?category, ?type, ?source or
// ?section), and what this person installed (?view=installed). The server sends the first rows of a list,
// so it is there on arrival; the browser then searches the whole index itself (api/plugins).
export const load: PageServerLoad = async ({ locals, url, depends }) => {
	depends("chat:plugins");
	const userId = locals.user?._id?.toString();
	if (!userId || !pluginsEnabled()) redirect(302, `${base}/settings`);
	const [result, mine] = [await loadCatalog(), await installedPluginsFor(userId)];
	const catalog = result.ok ? result.catalog : null;
	const all = catalog ? [...catalog.plugins.values()].map((p) => p.listing) : [];
	const listing = (id: string) => catalog?.plugins.get(id)?.listing;
	const pick = (ids: readonly string[]) => ids.flatMap((id) => listing(id) ?? []);

	const param = (name: string) => url.searchParams.get(name)?.trim().slice(0, 100) ?? "";
	const filters = { q: param("q"), category: param("category"), type: param("type"), source: param("source") };
	const section = catalog?.sections.find((s) => s.id === param("section"));
	const view = param("view") === "installed" ? ("installed" as const) : section || Object.values(filters).some(Boolean) || url.searchParams.has("all") ? ("list" as const) : ("home" as const);

	const inCategory = (id: string): PluginListing[] => all.filter((p) => p.categories.includes(id));
	const shelf = (s: { id: string; title: string; subtitle: string | null }, items: PluginListing[], href: string) => ({
		...s,
		href: items.length > SHELF_LENGTH || all.length > SMALL_CATALOG ? href : null,
		items: items.slice(0, SHELF_LENGTH),
	});
	// A catalog with no shelves of its own gets one per category, or one of everything when it is small.
	const ownShelves = catalog?.sections.filter((s) => s.style === "shelf") ?? [];
	const shelves = ownShelves.length
		? ownShelves.map((s) => shelf(s, pick(s.pluginIds), `?section=${encodeURIComponent(s.id)}`))
		: all.length <= SMALL_CATALOG
			? [shelf({ id: "all", title: catalog?.displayName ?? "Plugins", subtitle: catalog?.description ?? null }, all, "?all")]
			: (catalog?.categories ?? []).slice(0, 8).map((c) => shelf({ ...c, subtitle: null }, inCategory(c.id), `?category=${encodeURIComponent(c.id)}`));
	const matches = view === "list" ? (section ? pick(section.pluginIds) : searchListings(all, filters)) : [];

	return {
		settingsWide: true,
		view,
		filters,
		error: result.ok ? null : result.error,
		catalog: catalog ? { displayName: catalog.displayName, total: all.length, skipped: catalog.skipped } : null,
		categories: (catalog?.categories ?? []).map((c) => ({ ...c, count: inCategory(c.id).length })).filter((c) => c.count > 0),
		sources: [...new Set(all.flatMap((p) => p.source?.marketplace ?? []))].sort(),
		home:
			view === "home"
				? {
						hero: catalog?.sections.filter((s) => s.style === "hero").map((s) => ({ title: s.title, items: pick(s.pluginIds).slice(0, 3) }))[0] ?? null,
						shelves: shelves.filter((s) => s.items.length),
					}
				: null,
		list: view === "list" ? { section: section ? { title: section.title, subtitle: section.subtitle } : null, first: matches.slice(0, section ? 500 : PLUGINS_PER_PAGE), total: matches.length } : null,
		installed: mine.map(summaryOf),
		// One the catalog no longer lists stays here while it is installed, so it can always be uninstalled.
		installedListings: view === "installed" ? mine.map((p) => listing(p.manifest.id) ?? listingOf(p.manifest)) : [],
	};
};
