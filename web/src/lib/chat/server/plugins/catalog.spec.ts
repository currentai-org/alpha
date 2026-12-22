import { beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import starter from "../../../../../config/plugin-catalog.json";
import { loadCatalog } from "./catalog";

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
		for (const [i, res] of [new Response("no", { status: 500 }), new Response("<html>"), Response.json({ ...starter, schemaVersion: 9 }), new Response("x".repeat(3 * 1024 * 1024))].entries()) {
			cfg.PLUGIN_CATALOG_URL = `https://plugins.example/bad-${i}.json`;
			expect(await loadCatalog(async () => res)).toEqual({ ok: false, error: expect.any(String) });
		}
	});
});
