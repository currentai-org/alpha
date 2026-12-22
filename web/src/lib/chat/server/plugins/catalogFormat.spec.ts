import { describe, expect, it } from "vitest";
import starter from "../../../../../config/plugin-catalog.json";
import { CatalogRefused, manifestDigest, readCatalog } from "./catalogFormat";

const [grant, notion] = starter.plugins;
const catalog = (...plugins: unknown[]) => ({ ...starter, plugins });
/** The reason `plugin` is skipped for, with a good plugin beside it that still loads. */
function skipReason(plugin: unknown): string {
	const read = readCatalog(catalog(plugin, grant));
	expect(read.plugins.map((p) => p.id)).toEqual(["grant-writer"]);
	expect(read.skipped).toHaveLength(1);
	return read.skipped[0].reason;
}
const server = (over: object) => ({ ...notion, mcpServers: [{ ...notion.mcpServers[0], ...over }] });

describe("the starter catalog", () => {
	it("loads whole, with nothing skipped", () => {
		const read = readCatalog(starter);
		expect(read.plugins.map((p) => p.id)).toEqual(["grant-writer", "notion"]);
		expect(read.skipped).toEqual([]);
	});
});

describe("a catalog as a whole", () => {
	it("is refused when its schema version is missing or not 1", () => {
		expect(() => readCatalog({ ...starter, schemaVersion: 2 })).toThrow(CatalogRefused);
		expect(() => readCatalog({ ...starter, schemaVersion: undefined })).toThrow(CatalogRefused);
		expect(() => readCatalog(null)).toThrow(CatalogRefused);
	});

	it("loads when it carries fields this reader does not know", () => {
		const read = readCatalog({ ...starter, signedBy: "x", plugins: [{ ...grant, rating: 5 }] });
		expect(read.plugins[0]).not.toHaveProperty("rating");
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
		const [a] = readCatalog(catalog(grant)).plugins;
		const [b] = readCatalog(catalog({ ...grant, skills: [{ ...grant.skills[0], instructions: "Something else." }] })).plugins;
		expect(manifestDigest(a)).toBe(manifestDigest(readCatalog(catalog(grant)).plugins[0]));
		expect(manifestDigest(a)).not.toBe(manifestDigest(b));
	});
});
