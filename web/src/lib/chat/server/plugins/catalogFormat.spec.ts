import { describe, expect, it } from "vitest";
import starter from "../../../../../config/plugin-catalog.json";
import { createHash } from "node:crypto";
import { CatalogRefused, manifestDigest, readCatalog, readDetail, type PluginManifest } from "./catalogFormat";

const [grant, notion] = starter.plugins;
const catalog = (...plugins: unknown[]) => ({ ...starter, plugins });
/** The reason `plugin` is skipped for, with a good plugin beside it that still loads. */
function skipReason(plugin: unknown): string {
	const read = readCatalog(catalog(plugin, grant));
	expect([...read.plugins.keys()]).toEqual(["grant-writer"]);
	expect(read.skipped).toHaveLength(1);
	return read.skipped[0].reason;
}
const server = (over: object) => ({ ...notion, mcpServers: [{ ...notion.mcpServers[0], ...over }] });

describe("the starter catalog", () => {
	it("loads whole, with nothing skipped", () => {
		const read = readCatalog(starter);
		expect([...read.plugins.keys()]).toEqual(["grant-writer", "notion"]);
		expect(read.skipped).toEqual([]);
	});
});

describe("a catalog as a whole", () => {
	it("is refused when its schema version is missing or one this reader doesn't know", () => {
		expect(() => readCatalog({ ...starter, schemaVersion: 3 })).toThrow(CatalogRefused);
		expect(() => readCatalog({ ...starter, schemaVersion: undefined })).toThrow(CatalogRefused);
		expect(() => readCatalog(null)).toThrow(CatalogRefused);
	});

	it("loads when it carries fields this reader does not know", () => {
		const read = readCatalog({ ...starter, signedBy: "x", plugins: [{ ...grant, rating: 5 }] });
		expect(read.plugins.get("grant-writer")?.listing).not.toHaveProperty("rating");
	});
});

describe("a plugin that breaks a rule is skipped with a reason and the rest still load", () => {
	it("when its server is not https, or is on a private or loopback address", () => {
		for (const url of ["http://mcp.notion.com/mcp", "http://localhost:3000/mcp", "https://localhost/mcp", "https://10.0.0.5/mcp"])
			expect(skipReason({ ...server({ url }), permissions: [{ id: "network", hosts: [new URL(url).host], reason: "r" }] })).toContain("public https address");
	});

	it("when its server's host is not in its network permission", () => {
		expect(skipReason(server({ url: "https://evil.example/mcp" }))).toContain("evil.example");
		expect(skipReason({ ...notion, permissions: [] })).toContain("mcp.notion.com");
	});

	it("when it asks for a permission this app can't put into words", () => {
		expect(skipReason({ ...grant, id: "other", permissions: [{ id: "shell", reason: "r" }] })).toContain("permissions");
	});

	it("when its publisher link is not https", () => {
		expect(skipReason({ ...grant, id: "other", publisher: { name: "x", url: "javascript:alert(1)" } })).toContain("publisher");
	});

	it("when a skill's name can't be typed after a slash", () => {
		expect(skipReason({ ...grant, id: "other", skills: [{ ...grant.skills[0], name: "Grant Proposal" }] })).toContain("skills");
	});

	it("when it adds nothing, repeats an id, or is not an object", () => {
		expect(skipReason({ ...grant, id: "other", skills: [] })).toContain("adds no skill");
		expect(readCatalog(catalog(grant, grant)).skipped).toEqual([{ id: "grant-writer", reason: expect.stringContaining("same id") }]);
		expect(skipReason("nope")).toBeTruthy();
	});
});

describe("the digest a permission review carries", () => {
	it("changes when anything the plugin adds changes", () => {
		const whole = (plugin: object): PluginManifest => {
			const [entry] = readCatalog(catalog(plugin)).plugins.values();
			if (entry.detail.kind !== "inline") throw new Error("a version 1 plugin is whole in its catalog");
			return entry.detail.manifest;
		};
		const digest = manifestDigest(whole(grant));
		expect(manifestDigest(whole(grant))).toBe(digest);
		expect(manifestDigest(whole({ ...grant, skills: [{ ...grant.skills[0], instructions: "Something else." }] }))).not.toBe(digest);
	});
});

const row = {
	id: "io.github.example_tool",
	version: "2.0.0",
	displayName: "Example",
	description: "Does an example.",
	publisher: { name: "Someone", url: null },
	license: null,
	categories: ["writing"],
	icon: "icons/example.webp",
	accentColor: "#123456",
	provides: ["skills"],
	source: { marketplace: "claude", url: "https://claude.example/x", repo: "someone/example", commit: "abc" },
	compatibility: "full",
	compatibilityNotes: [],
	detail: "plugins/example.json",
	detailSha256: "a".repeat(64),
};
const index = (plugins: unknown[], over: object = {}) => ({
	schemaVersion: 2,
	name: "big",
	displayName: "Big catalog",
	categories: [{ id: "writing", title: "Writing" }, { id: "empty", title: "Empty" }],
	sections: [{ id: "top", title: "Top", style: "hero", pluginIds: [row.id, "gone"] }, { id: "none", title: "None", style: "shelf", pluginIds: ["gone"] }],
	plugins,
	...over,
});
const only = (over: object) => {
	const read = readCatalog(index([{ ...row, ...over }]));
	return { listing: read.plugins.get(row.id)?.listing, icon: read.plugins.get(row.id)?.icon, reason: read.skipped[0]?.reason };
};

describe("a version 2 index", () => {
	it("lists each plugin with where it is listed, and drops shelf entries and categories with nothing behind them", () => {
		const read = readCatalog(index([row]));
		expect(read.plugins.get(row.id)?.listing).toMatchObject({ source: { marketplace: "claude" }, license: null, icon: true, signIn: null });
		expect(read.plugins.get(row.id)?.listing.featured).toBe(true);
		expect(read.sections).toEqual([{ id: "top", title: "Top", subtitle: null, style: "hero", pluginIds: [row.id] }]);
		expect(read.categories).toEqual([{ id: "writing", title: "Writing" }]);
	});

	it("skips a plugin whose file would be outside the catalog's folder, or that names no hash", () => {
		for (const detail of ["../secret.json", "/etc/passwd", "https://evil.example/x.json", "//evil.example/x.json", "a/../../b.json", "a\\..\\b.json"])
			expect(only({ detail }).reason, detail).toContain("detail");
		expect(only({ detailSha256: undefined }).reason).toContain("detailSha256");
	});

	it("keeps a plugin whose icon or links can't be shown, without them", () => {
		expect(only({ icon: "https://tracker.example/pixel.png" })).toMatchObject({ icon: null, listing: { icon: false } });
		expect(only({ publisher: { name: "Someone", url: "javascript:alert(1)" } }).listing?.publisher).toEqual({ name: "Someone", url: null });
	});

	it("says what the catalog expects of signing in, and nothing for a word it doesn't know", () => {
		expect(only({ signIn: "likely-blocked", signInNote: "Approved apps only." }).listing?.signIn).toEqual({ state: "likely-blocked", note: "Approved apps only." });
		expect(only({ signIn: "ready" }).listing?.signIn).toEqual({ state: "ready", note: null });
		expect(only({ signIn: "maybe" }).listing?.signIn).toBeNull();
	});

	describe("keywords", () => {
		const read = (keywords: unknown) => {
			const got = only({ keywords });
			expect(got.reason).toBeUndefined();
			expect(got.listing?.displayName).toBe("Example");
			return got.listing?.keywords;
		};

		it("are read in the catalog's order, up to the longest and shortest allowed", () => {
			const keywords = ["notes", "team knowledge base", "ai", "c++", "café", "x".repeat(40)];
			expect(read(keywords)).toEqual(keywords);
		});

		it("are nothing for a plugin without them", () => {
			expect(only({}).listing?.keywords).toBeUndefined();
			expect(read([])).toBeUndefined();
		});

		it("never cost the plugin when they aren't a list", () => {
			for (const bad of [null, "notes", 7, true, { 0: "notes" }]) expect(read(bad), JSON.stringify(bad)).toBeUndefined();
		});

		it("drop the ones that break a rule and keep the rest", () => {
			const bad = ["Notes", "a", "", " notes", "notes ", "two  spaces", "one two three four", "tab\there", "line\nbreak", "zero\u200bwidth", "--", "x".repeat(41), 3, null, ["notes"], { word: "notes" }];
			for (const k of bad) expect(read([k, "wiki"]), JSON.stringify(k)).toEqual(["wiki"]);
			expect(read(bad)).toBeUndefined();
		});

		it("are the first twelve usable ones, each once, however many are sent", () => {
			const words = Array.from({ length: 10_000 }, (_, i) => `word ${i}`);
			expect(read(["Bad", "word 0", ...words])).toEqual(words.slice(0, 12));
		});

		it("don't reach the plugin that is reviewed and installed", () => {
			const { listing } = only({ keywords: ["notes"] });
			const file = (over: object) => {
				const bytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, plugin: { ...grant, id: row.id, version: row.version, ...over } }));
				return readDetail(bytes, listing!, createHash("sha256").update(bytes).digest("hex"));
			};
			expect(file({ keywords: ["notes"] })).not.toHaveProperty("keywords");
			expect(manifestDigest(file({ keywords: ["notes"] }))).toBe(manifestDigest(file({})));
		});
	});

	it("takes thousands of plugins, and is refused whole past a firm limit", () => {
		const many = (n: number) => index(Array.from({ length: n }, (_, i) => ({ ...row, id: `p-${i}` })));
		expect(readCatalog(many(4_000)).plugins.size).toBe(4_000);
		expect(() => readCatalog(many(5_001))).toThrow(CatalogRefused);
	});
});

describe("a version 2 plugin file", () => {
	const listing = readCatalog(index([row])).plugins.get(row.id)!.listing;
	const plugin = { ...grant, id: row.id, version: row.version, license: null, categories: ["writing"] };
	const read = (p: object, tamper = "") => {
		const text = JSON.stringify({ schemaVersion: 2, plugin: p });
		return readDetail(new TextEncoder().encode(text + tamper), listing, createHash("sha256").update(text).digest("hex"));
	};
	const service = { name: "Example Tools!", displayName: "Example", transport: "streamable-http", url: "https://mcp.example.com/mcp", auth: "bearer" };
	const network = [{ id: "network", hosts: ["mcp.example.com"], reason: "r" }];

	it("is used only when its bytes, id and version are what the index lists", () => {
		expect(read(plugin).id).toBe(row.id);
		expect(() => read(plugin, " ")).toThrow(/isn't the one its catalog lists/);
		expect(() => read({ ...plugin, id: "other" })).toThrow(/another plugin or version/);
		expect(() => read({ ...plugin, version: "2.0.1" })).toThrow(/another plugin or version/);
	});

	it("gives a skill and a server names that work here, however the marketplace spells them", () => {
		const got = read({ ...plugin, permissions: network, skills: [{ ...grant.skills[0], name: "Grant Proposal" }], mcpServers: [service] });
		expect(got.skills[0].name).toBe("grant-proposal");
		expect(got.mcpServers[0]).toMatchObject({ name: "example-tools", auth: "bearer" });
	});

	it("keeps the credit its licence asks for, and is refused when that credit can't be shown", () => {
		const attribution = { text: " Skill text by A. ", sourceUrl: "https://example.com/a", licenseFiles: ["licenses/a.txt"] };
		expect(read({ ...plugin, attribution }).attribution).toEqual({ ...attribution, text: "Skill text by A." });
		expect(read(plugin).attribution).toBeUndefined();
		for (const sourceUrl of ["javascript:alert(1)", "http://example.com/a"]) expect(read({ ...plugin, attribution: { ...attribution, sourceUrl } }).attribution?.sourceUrl).toBeNull();
		for (const path of ["../secret.txt", "/etc/passwd", "https://elsewhere.example/a.txt", "//elsewhere.example/a.txt", "licenses/%2e%2e/a.txt", "a/../../b.txt"])
			expect(() => read({ ...plugin, attribution: { ...attribution, licenseFiles: [path] } }), path).toThrow(/beside the catalog/);
		expect(() => read({ ...plugin, attribution: { ...attribution, text: "" } })).toThrow(/attribution/);
	});

	it("keeps every version 1 rule about where a server may be", () => {
		expect(() => read({ ...plugin, permissions: [], mcpServers: [service] })).toThrow(/network permission/);
		for (const url of ["http://mcp.example.com/mcp", "https://10.0.0.5/mcp", "https://localhost/mcp"])
			expect(() => read({ ...plugin, permissions: [{ ...network[0], hosts: [new URL(url).host] }], mcpServers: [{ ...service, url }] }), url).toThrow(/public https/);
		expect(() => read({ ...plugin, permissions: network, mcpServers: [{ ...service, transport: "stdio" }] })).toThrow(/transport/);
	});
});
