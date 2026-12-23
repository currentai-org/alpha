import { describe, expect, it } from "vitest";
import { listedIn, NO_FILTERS, relatedListings, searchListings, type PluginListing } from "./listing";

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
	...over,
});
const found = (all: PluginListing[], over: object) => searchListings(all, { ...NO_FILTERS, ...over }).map((p) => p.id);

describe("searching the plugins", () => {
	it("puts the plugin called that first, then names that start with it, then ones that only mention it", () => {
		const all = [plugin("a", { description: "Works with notes" }), plugin("Team notes"), plugin("Notes for teams"), plugin("Notes")];
		expect(found(all, { q: "notes" })).toEqual(["Notes", "Notes for teams", "Team notes", "a"]);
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

describe("what a plugin's page says about others", () => {
	it("names the marketplace as where it is listed, and one it has no words for by its own id", () => {
		expect(listedIn(plugin("x").source!)).toBe("Listed in Claude’s marketplace");
		expect(listedIn({ marketplace: "elsewhere", url: null, repo: null, commit: null })).toBe("Listed in elsewhere");
	});

	it("relates plugins that share a category, and never the plugin itself", () => {
		const it = plugin("it", { categories: ["data"] });
		expect(relatedListings([it, plugin("near", { categories: ["data"] }), plugin("far")], it).map((p) => p.id)).toEqual(["near"]);
	});
});
