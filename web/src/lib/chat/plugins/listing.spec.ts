import { describe, expect, it } from "vitest";
import { caveatsOf, listedIn, NO_FILTERS, relatedListings, searchListings, type PluginListing } from "./listing";

const plugin = (id: string, over: Partial<PluginListing> = {}): PluginListing => ({
	id,
	version: "1",
	displayName: id,
	description: "",
	publisher: { name: "Someone", url: null },
	license: null,
	categories: [],
	icon: false,
	provides: ["skills"],
	source: { marketplace: "claude", url: null, repo: null, commit: null },
	compatibility: "full",
	compatibilityNotes: [],
	signIn: null,
	featured: false,
	...over,
});
const found = (all: PluginListing[], over: object) => searchListings(all, { ...NO_FILTERS, ...over }).map((p) => p.id);

// Rows of the shared catalog of 2026-12, word for word: name, publisher, whether a shelf holds it, description.
const FROM_THE_CATALOG: [string, string, boolean, string][] = [
	["Clappie", "Cursor", false, "Clappie is a teleprompter app for iPhone and Android. Ask Grok for a script and it lands in the app split into scenes, with the lines to say and the shot notes, ready to read next to the front camera. Before a take you can share one still of a scene with Grok for 10 minutes; Grok compares the shot…"],
	["Craft", "Craft Docs Ltd", false, "Notes & second brain"],
	["Crimson Health", "Cursor", false, "Read your Crimson Health medications, labs, wearable trends, and goals, and add journal notes."],
	["Evernote", "Evernote", true, "Search, edit and organize your Evernote notes"],
	["Fathom", "Fathom", true, "Search your meeting notes and transcripts from Fathom"],
	["Goodnotes", "Goodnotes", false, "Turn AI insights into documents"],
	["Granola", "Granola", true, "Search your meeting notes from Granola"],
	["Krisp", "Krisp", false, "Add your meetings context via transcripts and notes"],
	["Mem", "Mem Labs, Inc.", false, "The AI notebook for everything on your mind"],
	["Notion", "Notion", true, "Search, write and update pages in your team's Notion workspace"],
	["Otter.ai", "Otter.ai", true, "Search your meeting recordings and notes from Otter"],
	["tl;dv - AI Note Taker & Meeting Recorder: Transcripts, Summaries & Meeting…", "tldx solutions GmbH", false, "Meeting transcripts, notes & action items in your assistant"],
	["TwinMind", "TwinMind", false, "AI notes & Memory"],
	["Zendesk", "Cursor", false, "Investigate tickets, customer history, queues, and knowledge, draft replies and internal notes, and update tickets in Zendesk with your existing permissions. To use this plugin, please enroll in the Zendesk Bridge from Zendesk Admin Center > AI > External AI. Read the announcement…"],
];
const catalogRows = FROM_THE_CATALOG.map(([name, publisher, featured, description]) => plugin(name, { publisher: { name: publisher, url: null }, featured, description }));

describe("searching the plugins", () => {
	it("puts the plugin called that first, then names that start with it, then ones that only mention it", () => {
		const all = [plugin("a", { description: "Works with notes" }), plugin("Team notes"), plugin("Notes for teams"), plugin("Notes")];
		expect(found(all, { q: "notes" })).toEqual(["Notes", "Notes for teams", "Team notes", "a"]);
	});

	it("answers \"notes\" in the real catalog with note apps, then short lines about notes, then passing mentions", () => {
		expect(found(catalogRows, { q: "notes" })).toEqual([
			// Named for notes, the featured one first.
			"Evernote", "Goodnotes", "tl;dv - AI Note Taker & Meeting Recorder: Transcripts, Summaries & Meeting…",
			// Say so in their short line, the featured ones first.
			"Fathom", "Granola", "Otter.ai", "Craft", "Krisp", "TwinMind",
			// Mention notes further into a longer text.
			"Clappie", "Crimson Health", "Zendesk",
		]);
	});

	it("leaves out a plugin whose catalog entry never says the word, however well known", () => {
		expect(found(catalogRows, { q: "notes" })).not.toContain("Notion");
		expect(found(catalogRows, { q: "notion" })).toEqual(["Notion"]);
	});

	describe("with the catalog's keywords", () => {
		const withKeywords = (keywords: Record<string, string[]>) => catalogRows.map((p) => ({ ...p, keywords: keywords[p.id] }));
		const notion = { Notion: ["notes", "wiki", "team docs"] };

		it("finds Notion by \"notes\" beside the short lines about notes, after every plugin named for them", () => {
			expect(found(withKeywords(notion), { q: "notes" })).toEqual([
				"Evernote", "Goodnotes", "tl;dv - AI Note Taker & Meeting Recorder: Transcripts, Summaries & Meeting…",
				"Fathom", "Granola", "Notion", "Otter.ai", "Craft", "Krisp", "TwinMind",
				"Clappie", "Crimson Health", "Zendesk",
			]);
		});

		it("answers part of a keyword, its singular, and a search split between name and keyword", () => {
			for (const q of ["note", "wik", "docs", "notion wiki"]) expect(found(withKeywords(notion), { q }), q).toContain("Notion");
			expect(found(withKeywords({ Notion: ["note"] }), { q: "notes" })).toContain("Notion");
		});

		it("puts a keyword that starts with the search ahead of a longer one it is only part of", () => {
			// Keywords of the shared catalog of 2026-12.
			const all = [
				plugin("Buffer", { featured: true, keywords: ["social media scheduling", "content calendar", "marketing"] }),
				plugin("Cal.com", { keywords: ["calendar", "appointments", "meeting link", "book a meeting"] }),
				plugin("Miro", { featured: true, keywords: ["whiteboard", "sticky notes", "brainstorming"] }),
				plugin("Mentions", { featured: true, description: "Does many other things for a team, at length, in the way that some catalogs do, with calendar and notes" }),
				plugin("Notion", { keywords: ["notes", "wiki", "project management"] }),
				plugin("Read AI", { keywords: ["meeting notes", "note taking"] }),
			];
			expect(found(all, { q: "calendar" })).toEqual(["Cal.com", "Buffer", "Mentions"]);
			expect(found(all, { q: "notes" })).toEqual(["Notion", "Read AI", "Miro", "Mentions"]);
			expect(found([...all, plugin("Asana", { featured: true, keywords: ["project tracking", "team management"] })], { q: "project management" })).toEqual(["Notion", "Asana"]);
		});

		it("never puts a keyword ahead of a name, even for a featured plugin", () => {
			const all = [plugin("Zed", { featured: true, keywords: ["linear"] }), plugin("My Linear"), plugin("Linear")];
			expect(found(all, { q: "linear" })).toEqual(["Linear", "My Linear", "Zed"]);
		});

		it("changes no other search, and nothing about which plugins are related", () => {
			for (const q of ["", "meeting", "tickets", "notion"]) expect(found(withKeywords(notion), { q }), q).toEqual(found(catalogRows, { q }));
			const related = (keywords?: string[]) => {
				const [to, ...rest] = ["Tasks", "Abacus", "Zebra"].map((id) => plugin(id, { categories: ["work"], keywords: id === "Abacus" ? undefined : keywords }));
				return relatedListings([to, ...rest], to).map((p) => p.id);
			};
			expect(related(["shared"])).toEqual(related());
		});
	});

	it("keeps a chance run of letters inside a name or a word below a plugin that means it", () => {
		const all = [plugin("Smartsheet", { featured: true }), plugin("Partner"), plugin("Studio", { description: "Make art" }), plugin("Art Room")];
		expect(found(all, { q: "art" })).toEqual(["Art Room", "Studio", "Smartsheet", "Partner"]);
	});

	it("puts the plugin called exactly that ahead of a featured one", () => {
		expect(found([plugin("Linear Notes", { featured: true }), plugin("Linear")], { q: "linear" })).toEqual(["Linear", "Linear Notes"]);
	});

	it("finds nothing for punctuation alone, and ignores it around words", () => {
		expect(found(catalogRows, { q: "…!" })).toEqual([]);
		expect(found(catalogRows, { q: "otter.ai" })).toEqual(["Otter.ai"]);
	});

	it("needs every word, in any order and with or without accents", () => {
		const all = [plugin("Café Planner", { publisher: { name: "Berlin Works", url: null } }), plugin("Café")];
		expect(found(all, { q: "berlin cafe" })).toEqual(["Café Planner"]);
	});

	it("narrows by category, kind and marketplace together", () => {
		const all = [
			plugin("yes", { categories: ["data"], provides: ["connectors"] }),
			plugin("other-kind", { categories: ["data"] }),
			plugin("other-place", { categories: ["data"], provides: ["connectors"], source: { marketplace: "cursor", url: null, repo: null, commit: null } }),
		];
		expect(found(all, { category: "data", type: "connectors", source: "claude" })).toEqual(["yes"]);
	});

	it("answers from thousands of plugins fast enough to follow typing", () => {
		const all = Array.from({ length: 5_000 }, (_, i) => plugin(`Plugin ${i}`, { description: "Reads, writes and summarises things for a team. ".repeat(4) }));
		searchListings(all, { ...NO_FILTERS, q: "warm" });
		const start = performance.now();
		expect(searchListings(all, { ...NO_FILTERS, q: "team 4999" })).toHaveLength(1);
		expect(performance.now() - start).toBeLessThan(150);
	});
});

describe("what to know before getting a plugin", () => {
	const note = "This service only accepts apps it has approved.";
	const about = "Sign-in may not work yet: this service only accepts apps it has approved.";
	const signIn = { state: "likely-blocked" as const, note };

	it("says once that signing in may fail, and still says what else doesn't work", () => {
		expect(caveatsOf(plugin("a", { signIn, compatibility: "partial", compatibilityNotes: [about] }))).toEqual({ signIn: note, partial: false, notes: [] });
		expect(caveatsOf(plugin("b", { signIn, compatibility: "partial", compatibilityNotes: [about, "1 of 2 skills is not included."] }))).toEqual({ signIn: note, partial: true, notes: ["1 of 2 skills is not included."] });
	});

	it("keeps every note when the catalog doesn't expect the sign-in to fail", () => {
		for (const state of ["ready", "unverified"] as const)
			expect(caveatsOf(plugin("a", { signIn: { state, note }, compatibility: "partial", compatibilityNotes: [about] }))).toEqual({ signIn: null, partial: true, notes: [about] });
		expect(caveatsOf(plugin("b", { signIn: null }))).toEqual({ signIn: null, partial: false, notes: [] });
	});
});

describe("what a plugin's page says about others", () => {
	it("names the marketplace as where it is listed, and one it has no words for by its own id", () => {
		expect(listedIn(plugin("x").source!)).toBe("Listed in Claude’s marketplace");
		expect(listedIn({ marketplace: "elsewhere", url: null, repo: null, commit: null })).toBe("Listed in elsewhere");
	});

	it("relates first the plugins of a category that do the same sort of work, rather than the first by name", () => {
		const tasks = plugin("Tasks", { categories: ["work"], description: "Plan tasks and projects with your team" });
		const all = [tasks, plugin("Abacus", { categories: ["work"], description: "Look at invoices with your team" }), plugin("Zebra", { categories: ["work"], description: "Follow tasks in your projects" }), ...Array.from({ length: 5 }, (_, i) => plugin(`other-${i}`, { description: "Does things with your team" }))];
		expect(relatedListings(all, tasks).map((p) => p.id)).toEqual(["Zebra", "Abacus"]);
	});

	it("relates plugins that share a category, and never the plugin itself", () => {
		const it = plugin("it", { categories: ["data"] });
		expect(relatedListings([it, plugin("near", { categories: ["data"] }), plugin("far")], it).map((p) => p.id)).toEqual(["near"]);
	});
});
