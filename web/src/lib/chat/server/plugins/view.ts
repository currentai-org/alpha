// What the Plugins pages and the install dialog show for one plugin, built in one place so the review a
// person agrees to reads the same wherever they pressed Get.
import { CHAT_API_PATH, mcpConnectPath } from "$lib/chat/paths";
import type { PluginListing } from "$lib/chat/plugins/listing";
import { loadCatalog, loadPlugin } from "./catalog";
import { listingOf, manifestDigest, type PluginManifest } from "./catalogFormat";
import { installedPluginsFor, installReview, nextFor } from "./plugins";

const AUTH_NOTE = {
	oauth: "You sign in after installing",
	bearer: "You paste a token from the service after installing",
	none: "No sign-in needed",
	unknown: "Asks you to sign in if the service needs it",
} as const;

function addsOf(m: PluginManifest) {
	return {
		permissions: m.permissions,
		skills: m.skills,
		services: m.mcpServers.map((s) => ({ name: s.name, displayName: s.displayName, host: new URL(s.url).host, auth: s.auth, authNote: AUTH_NOTE[s.auth] })),
	};
}

/** Everything about one plugin for this person, or null when neither the catalog nor they have it. */
export async function pluginView(userId: string, id: string) {
	const [found, mine] = [await loadPlugin(id), (await installedPluginsFor(userId)).find((p) => p.manifest.id === id)];
	const listed: PluginListing | undefined = found.ok ? found.entry.listing : found.entry?.listing;
	if (!mine && !listed) return null;
	const listing = listed ?? listingOf(mine!.manifest);
	// Said about an installed plugin as it was installed, not as the catalog has it now.
	const review = !mine && found.ok ? await installReview(userId, found.manifest) : null;
	const manifest = mine?.manifest ?? (found.ok ? found.manifest : null);
	return {
		listing,
		longDescription: manifest?.longDescription ?? null,
		/** Who wrote its skills' text, and the licences it comes under, as links to their words. */
		credit: manifest?.attribution
			? {
					text: manifest.attribution.text,
					sourceUrl: manifest.attribution.sourceUrl,
					licenses: manifest.attribution.licenseFiles.map((_, i) => `${CHAT_API_PATH}/plugins/${encodeURIComponent(id)}/license/${i}`),
				}
			: null,
		// What the plugin holds as listed; the review below holds what this person would get.
		adds: manifest ? addsOf(manifest) : null,
		/** Why its file could not be used, when it could not. */
		error: !mine && !found.ok ? found.error : null,
		review: review
			? { digest: manifestDigest(review.manifest), ...addsOf(review.manifest), blockers: review.blockers, notes: review.notes, findings: review.findings }
			: null,
		installed: mine
			? {
					next: nextFor(mine),
					skills: mine.skills,
					missing: mine.missing,
					version: mine.manifest.version,
					// Plugins don't update on their own; the page says when the catalog has another version.
					newVersion: listed && listed.version !== mine.manifest.version ? listed.version : null,
					servers: mine.servers.map((s) => ({ ...s, connectHref: mcpConnectPath(s.id) })),
				}
			: null,
	};
}

export type PluginView = NonNullable<Awaited<ReturnType<typeof pluginView>>>;

/** Category ids as the catalog titles them; one it doesn't title is shown as it is. */
export async function categoryTitles(): Promise<Record<string, string>> {
	const result = await loadCatalog();
	return result.ok ? Object.fromEntries(result.catalog.categories.map((c) => [c.id, c.title])) : {};
}
