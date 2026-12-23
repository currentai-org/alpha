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
	/** On one of the catalog's own shelves, which puts it ahead of equally good answers to a search. */
	featured: boolean;
	/** Other words people look for it by. Only for search: never shown, and no say in what it is related to. */
	keywords?: string[];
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

/** A note about signing in, which `signIn` already says. Catalogs put it in both places. */
const ABOUT_SIGN_IN = /\bsign-?in\b|accepts? (other|only) apps|only accepts? apps/i;

/** What to know before getting a plugin: whether its sign-in may fail, and which parts don't work here. */
export function caveatsOf(p: Pick<PluginListing, "signIn" | "compatibility" | "compatibilityNotes">): { signIn: string | null; partial: boolean; notes: string[] } {
	const blocked = p.signIn?.state === "likely-blocked";
	const notes = p.compatibility === "partial" ? p.compatibilityNotes.filter((n) => !blocked || !ABOUT_SIGN_IN.test(n)) : [];
	return {
		signIn: blocked ? (p.signIn?.note ?? "This service may only let in apps it has approved.") : null,
		partial: p.compatibility === "partial" && (notes.length > 0 || !blocked),
		notes,
	};
}

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Text as its words with a space around each, so " note" finds one that starts so and "note " one that ends so. */
const spaced = (s: string) => ` ${(fold(s).match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;
/** "notes" also answers with "note". Short words stay as typed: "news" is not "new". */
const singular = (word: string) => (word.length > 4 && /[^s]s$/.test(word) ? word.slice(0, -1) : word);

/** What a list shows of a description at a glance. Some catalogs put whole paragraphs there. */
const TAGLINE_LENGTH = 80;
const taglineOf = (text: string) => (text.length <= TAGLINE_LENGTH ? text : text.slice(0, TAGLINE_LENGTH + 1).replace(/\S*$/, ""));

type Haystack = { name: string; tagline: string; keywords: string; all: string };
const haystacks = new WeakMap<PluginListing, Haystack>();
function haystackOf(p: PluginListing): Haystack {
	let h = haystacks.get(p);
	if (!h) {
		h = {
			name: spaced(p.displayName),
			tagline: spaced(taglineOf(p.description)),
			// Each behind a bar, so "| note" finds one that starts so and " note" one that only has it somewhere.
			keywords: (p.keywords ?? []).map((k) => `|${spaced(k)}`).join(""),
			all: spaced([p.displayName, p.description, p.publisher.name, p.id, ...p.categories].join(" ")),
		};
		haystacks.set(p, h);
	}
	return h;
}

const hasWord = (text: string, word: string, before = " ") => text.includes(before + word) || text.includes(`${before}${singular(word)} `);
/** Names run words together: "notes" is in Evernote and Goodnotes. A shorter ending is chance, as "art" in Smart. */
const endsName = (name: string, word: string) => {
	const one = singular(word);
	return one.length >= 4 && (name.includes(`${one} `) || name.includes(`${one}s `));
};

/** Where a search was answered, best first. A row is as good as the word it answers least well. */
const EXACT_NAME = 0, IN_NAME = 1, IN_TAGLINE_OR_KEYWORD = 2, INSIDE_KEYWORD = 3, IN_TEXT = 4;
function rank(h: Haystack, words: string[]): number | null {
	if (h.name === ` ${words.join(" ")} `) return EXACT_NAME;
	const startsKeyword = (text: string) => hasWord(h.keywords, text, "| ");
	// "project management" is one keyword, though its second word starts none.
	const wholeSearch = startsKeyword(words.join(" "));
	let worst = IN_NAME;
	for (const w of words) {
		if (hasWord(h.name, w) || endsName(h.name, w)) continue;
		if (hasWord(h.tagline, w) || wholeSearch || startsKeyword(w)) worst = Math.max(worst, IN_TAGLINE_OR_KEYWORD);
		// "sticky notes" is some way from "notes", and "content calendar" from "calendar".
		else if (hasWord(h.keywords, w)) worst = Math.max(worst, INSIDE_KEYWORD);
		else if (h.all.includes(w) || hasWord(h.all, w)) worst = IN_TEXT;
		else return null;
	}
	return worst;
}

/**
 * The rows these filters keep. A search puts names first, then short descriptions and the keywords that
 * start with it, then longer keywords it is only part of, then anything else a row says; among equals, featured ones lead, then names that begin with the search. Otherwise by name.
 */
export function searchListings(all: readonly PluginListing[], f: PluginFilters): PluginListing[] {
	const words = spaced(f.q).trim().split(" ").filter(Boolean);
	// Only punctuation was typed, which no plugin answers.
	if (!words.length && f.q.trim()) return [];
	const start = ` ${words.join(" ")}`;
	const kept: { p: PluginListing; order: number }[] = [];
	for (const p of all) {
		if (f.category && !p.categories.includes(f.category)) continue;
		if (f.type && !p.provides.includes(f.type as PluginProvides)) continue;
		if (f.source && p.source?.marketplace !== f.source) continue;
		if (!words.length) {
			kept.push({ p, order: 0 });
			continue;
		}
		const h = haystackOf(p);
		const r = rank(h, words);
		if (r !== null) kept.push({ p, order: r * 4 + (p.featured ? 0 : 2) + (h.name.startsWith(start) ? 0 : 1) });
	}
	return kept.sort((a, b) => a.order - b.order || a.p.displayName.localeCompare(b.p.displayName)).map((k) => k.p);
}

const wordsOf = (p: PluginListing) => new Set(fold(`${p.displayName} ${p.description}`).match(/\p{L}{3,}/gu) ?? []);
/** How many plugins of a catalog use each word, so a rare word they share counts for more than "your". */
const usedBy = new WeakMap<readonly PluginListing[], Map<string, number>>();
function wordUse(all: readonly PluginListing[]): Map<string, number> {
	let use = usedBy.get(all);
	if (!use) {
		use = new Map();
		for (const p of all) for (const w of wordsOf(p)) use.set(w, (use.get(w) ?? 0) + 1);
		usedBy.set(all, use);
	}
	return use;
}

/** Others a person looking at this one may want: in a category of its own, and for the same sort of work. */
export function relatedListings(all: readonly PluginListing[], to: PluginListing, count = 6): PluginListing[] {
	const use = wordUse(all);
	const own = wordsOf(to);
	return all
		.filter((p) => p.id !== to.id && p.categories.some((c) => to.categories.includes(c)))
		.map((p) => {
			const words = [...wordsOf(p)];
			const shared = words.reduce((sum, w) => sum + (own.has(w) ? Math.log(all.length / (use.get(w) ?? 1)) : 0), 0);
			// By length too, or whoever writes the most is related to everything.
			return { p, score: shared / Math.sqrt(words.length || 1) };
		})
		.sort((a, b) => b.score - a.score || a.p.displayName.localeCompare(b.p.displayName))
		.slice(0, count)
		.map((r) => r.p);
}
