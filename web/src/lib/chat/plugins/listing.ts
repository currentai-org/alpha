// What the Plugins pages know about a plugin before it is opened: one row of the catalog's index, the
// words for where it is listed, and the search and filters over the rows. No server imports: the browser
// searches the same way the server renders the first page, so typing never waits on a request.

export type PluginSource = {
	/** The catalog's own id for the marketplace; one this app has no words for is shown as it is. */
	marketplace: string;
	url: string | null;
	repo: string | null;
	commit: string | null;
};

export type PluginProvides = "skills" | "connectors";

export type PluginListing = {
	id: string;
	version: string;
	displayName: string;
	description: string;
	publisher: { name: string; url: string | null };
	license: string | null;
	/** Category ids; the catalog's `categories` holds their titles. */
	categories: string[];
	/** Whether the catalog has an icon for it, served by api/plugins/[id]/icon. */
	icon: boolean;
	provides: PluginProvides[];
	source: PluginSource | null;
	compatibility: "full" | "partial";
	compatibilityNotes: string[];
	/** Null when the catalog says nothing about it, as older ones do. */
	signIn: PluginSignIn | null;
};

/**
 * Whether signing in is expected to work, as the catalog's maker sees it: `ready` is no known concern and
 * not a tested sign-in, and only `likely-blocked` is worth saying to a person before they install.
 */
export type PluginSignIn = { state: "ready" | "likely-blocked" | "unverified"; note: string | null };

export type PluginCategory = { id: string; title: string };
export type PluginSection = { id: string; title: string; subtitle: string | null; style: "hero" | "shelf"; pluginIds: string[] };

/** What an installed plugin needs from the person next, which is what its button says. */
export type PluginNext =
	/** One service waits for its sign-in page. */
	| { kind: "sign-in"; href: string; service: string }
	/** Something that takes the plugin's own page: a token to paste, a service to check, several sign-ins. */
	| { kind: "finish"; label: string }
	/** Ready. `prompt` opens a chat with this in the composer, unsent. */
	| { kind: "use"; prompt: string }
	/** Everything it added has been removed since. */
	| { kind: "none" };

export type InstalledSummary = { id: string; displayName: string; next: PluginNext };

export type PluginFilters = { q: string; category: string; type: string; source: string };
export const NO_FILTERS: PluginFilters = { q: "", category: "", type: "", source: "" };

/** Rows a list shows at first, and how many more each time its end comes into view. */
export const PLUGINS_PER_PAGE = 48;

const MARKETPLACES: Record<string, string> = {
	claude: "Claude’s marketplace",
	cursor: "Cursor’s marketplace",
	"mcp-registry": "the MCP Registry",
	"current-ai": "Current AI’s catalog",
};
const SHORT: Record<string, string> = { claude: "Claude", cursor: "Cursor", "mcp-registry": "MCP Registry", "current-ai": "Current AI" };

/** "Listed in Claude’s marketplace": where a plugin was found, which is no endorsement by anyone. */
export const listedIn = (source: PluginSource): string => `Listed in ${MARKETPLACES[source.marketplace] ?? source.marketplace}`;
export const marketplaceName = (id: string): string => SHORT[id] ?? id;

export const PROVIDES_LABEL: Record<PluginProvides, string> = { skills: "Skills", connectors: "Connected services" };

export function providesLine(p: Pick<PluginListing, "provides">): string {
	return p.provides.length === 2 ? "Skills and services" : p.provides[0] === "connectors" ? "Connected service" : "Skills";
}

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

type Haystack = { name: string; words: string[]; rest: string };
const haystacks = new WeakMap<PluginListing, Haystack>();
function haystackOf(p: PluginListing): Haystack {
	let h = haystacks.get(p);
	if (!h) {
		const name = fold(p.displayName);
		h = { name, words: name.split(/[^\p{L}\p{N}]+/u), rest: fold([p.description, p.publisher.name, p.id, ...p.categories].join(" ")) };
		haystacks.set(p, h);
	}
	return h;
}

/** How well one row answers the words typed: null when a word is nowhere in it. Lower is better. */
function rank(p: PluginListing, query: string, words: string[]): number | null {
	const h = haystackOf(p);
	if (h.name === query) return 0;
	if (h.name.startsWith(query)) return 1;
	let worst = 2;
	for (const w of words) {
		if (h.words.some((n) => n.startsWith(w))) continue;
		if (h.name.includes(w)) worst = Math.max(worst, 3);
		else if (h.rest.includes(w)) worst = Math.max(worst, 4);
		else return null;
	}
	return worst;
}

/** The rows these filters keep: best match first for a search, by name otherwise. */
export function searchListings(all: readonly PluginListing[], f: PluginFilters): PluginListing[] {
	const query = fold(f.q).trim();
	const words = query.split(/\s+/).filter(Boolean);
	const kept: { p: PluginListing; rank: number }[] = [];
	for (const p of all) {
		if (f.category && !p.categories.includes(f.category)) continue;
		if (f.type && !p.provides.includes(f.type as PluginProvides)) continue;
		if (f.source && p.source?.marketplace !== f.source) continue;
		const r = words.length ? rank(p, query, words) : 0;
		if (r !== null) kept.push({ p, rank: r });
	}
	return kept.sort((a, b) => a.rank - b.rank || a.p.displayName.localeCompare(b.p.displayName)).map((k) => k.p);
}

/** Others a person looking at this one may want: the same categories first, then the same kind. */
export function relatedListings(all: readonly PluginListing[], to: PluginListing, count = 6): PluginListing[] {
	return all
		.filter((p) => p.id !== to.id)
		.map((p) => ({
			p,
			score: p.categories.filter((c) => to.categories.includes(c)).length * 2 + (p.provides.some((x) => to.provides.includes(x)) ? 1 : 0),
		}))
		.filter((r) => r.score > 1)
		.sort((a, b) => b.score - a.score || a.p.displayName.localeCompare(b.p.displayName))
		.slice(0, count)
		.map((r) => r.p);
}
