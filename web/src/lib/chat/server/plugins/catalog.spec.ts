import { beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import starter from "../../../../../config/plugin-catalog.json";
import { createHash } from "node:crypto";
import { loadCatalog, loadIcon, loadPlugin } from "./catalog";

beforeEach(() => {
	cfg.PLUGIN_CATALOG_URL = undefined;
});

describe("where the plugin catalog comes from", () => {
	it("is the committed starter when the operator names none, with no request made", async () => {
		const fetchFn = vi.fn();
		const got = await loadCatalog(fetchFn);
		expect(got.ok && got.catalog.name).toBe("current-ai-starter");
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("is the operator's address when one is set", async () => {
		cfg.PLUGIN_CATALOG_URL = "https://plugins.example/a.json";
		const got = await loadCatalog(async () => Response.json({ ...starter, name: "ours" }));
		expect(got.ok && got.catalog.name).toBe("ours");
	});

	it("says it failed, and never shows the starter instead, when the operator's address can't be read", async () => {
		for (const [i, res] of [new Response("no", { status: 500 }), new Response("<html>"), Response.json({ ...starter, schemaVersion: 9 }), new Response("x".repeat(9 * 1024 * 1024))].entries()) {
			cfg.PLUGIN_CATALOG_URL = `https://plugins.example/bad-${i}.json`;
			expect(await loadCatalog(async () => res)).toEqual({ ok: false, error: expect.any(String) });
		}
	});
});

describe("a catalog with a file per plugin", () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
	const file = JSON.stringify({ schemaVersion: 2, plugin: { ...starter.plugins[0], version: "1.0.0" } });
	let n = 0;
	/** Serves a one-plugin catalog at a new address, with `over` in place of the files it names. */
	function serve(over: Record<string, () => Response> = {}, row: object = {}) {
		const root = `https://plugins.example/${n++}/`;
		cfg.PLUGIN_CATALOG_URL = `${root}index.json`;
		const index = {
			schemaVersion: 2,
			name: "v2",
			displayName: "V2",
			plugins: [
				{
					id: "grant-writer",
					version: "1.0.0",
					displayName: "Grant Writer",
					description: "d",
					publisher: { name: "p" },
					icon: "icons/g.png",
					provides: ["skills"],
					source: { marketplace: "claude" },
					compatibility: "full",
					detail: "plugins/g.json",
					detailSha256: createHash("sha256").update(file).digest("hex"),
					...row,
				},
			],
		};
		const files: Record<string, () => Response> = { "index.json": () => Response.json(index), "plugins/g.json": () => new Response(file), "icons/g.png": () => new Response(PNG), ...over };
		return vi.fn(async (url: string | URL | Request) => files[String(url).slice(root.length)]?.() ?? new Response("no", { status: 404 }));
	}

	it("reads a plugin's file once it is asked for, and only once", async () => {
		const fetchFn = serve();
		expect((await loadCatalog(fetchFn)).ok).toBe(true);
		expect(fetchFn).toHaveBeenCalledTimes(1);
		expect(await loadPlugin("grant-writer", fetchFn)).toMatchObject({ ok: true, manifest: { id: "grant-writer" } });
		await loadPlugin("grant-writer", fetchFn);
		expect(fetchFn).toHaveBeenCalledTimes(2);
	});

	it("offers nothing to install when the file was swapped, is too large or is missing, and still says which plugin", async () => {
		for (const res of [() => new Response(`${file} `), () => new Response("x".repeat(3 * 1024 * 1024)), () => new Response("no", { status: 404 })]) {
			const got = await loadPlugin("grant-writer", serve({ "plugins/g.json": res }, { version: `1.0.${n}` }));
			expect(got).toMatchObject({ ok: false, error: expect.any(String), entry: { listing: { id: "grant-writer" } } });
			expect(got).not.toHaveProperty("manifest");
		}
	});

	it("serves an icon as what its bytes are, and never a page or a script under an image's name", async () => {
		expect((await loadIcon("grant-writer", serve()))?.type).toBe("image/png");
		expect(await loadIcon("grant-writer", serve({ "icons/g.png": () => new Response("<html><script>1</script>") }))).toBeNull();
		expect(await loadIcon("grant-writer", serve({ "icons/g.png": () => new Response("no", { status: 404 }) }))).toBeNull();
		expect(await loadIcon("grant-writer", serve({}, { icon: null }))).toBeNull();
	});

	it("keeps offering the catalog it has when a later read of it fails", async () => {
		const fetchFn = serve();
		await loadCatalog(fetchFn, 0);
		const got = await loadCatalog(async () => new Response("down", { status: 503 }), 60 * 60_000);
		expect(got.ok && got.catalog.name).toBe("v2");
	});
});
