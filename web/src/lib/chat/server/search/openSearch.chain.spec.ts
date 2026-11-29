import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const { configValues, logInfo, fallThroughInc } = vi.hoisted(() => ({
	configValues: {} as Record<string, string>,
	logInfo: vi.fn(),
	fallThroughInc: vi.fn(),
}));
vi.mock("$lib/chat/server/config", () => ({ config: configValues }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn: vi.fn(), info: logInfo, error: vi.fn() } }));
vi.mock("$lib/chat/server/metrics", () => ({
	MetricsServer: { getMetrics: () => ({ search: { fallThroughTotal: { inc: fallThroughInc } } }) },
}));
vi.mock("./entityCorrection", () => ({ correctEntityQuery: vi.fn().mockResolvedValue(undefined) }));

import { openSearch, wikipediaChain, resetKiwixArchiveMeta } from "./openSearch";

const kiwixFeed = (items: number) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>${"<item><title>Eiffel Tower</title><link>/content/wikipedia_en_top_mini/A/Eiffel_Tower</link><description>The <b>Eiffel</b> <b>Tower</b> is in Paris.</description></item>".repeat(items)}</channel></rss>`;

type Archive = "hits" | "empty" | "error";
type Live = "hits" | "empty" | "down";

// Records the order the two Wikipedia sources are asked in; every other engine answers with nothing.
function sources(archive: Archive, live: Live) {
	const asked: string[] = [];
	const fn = vi.fn(async (input: unknown) => {
		const u = new URL(String(input));
		if (u.hostname.endsWith(".wikipedia.org")) {
			asked.push("wikipedia");
			if (live === "down") throw new TypeError("fetch failed");
			const pages = live === "hits" ? { 1: { title: "Eiffel Tower", extract: "Live text.", index: 1 } } : {};
			return { ok: true, status: 200, json: async () => ({ query: { pages } }), text: async () => "" } as unknown as Response;
		}
		if (u.host === "kiwix:8080" && u.pathname === "/search") {
			asked.push("kiwix");
			if (archive === "error") return { ok: false, status: 500, json: async () => ({}), text: async () => "" } as unknown as Response;
			const text = kiwixFeed(archive === "hits" ? 1 : 0);
			return { ok: true, status: 200, json: async () => ({}), text: async () => text } as unknown as Response;
		}
		return { ok: u.host !== "kiwix:8080", status: u.host === "kiwix:8080" ? 404 : 200, json: async () => ({}), text: async () => "" } as unknown as Response;
	});
	vi.stubGlobal("fetch", fn);
	return asked;
}

const fallThroughLogs = () =>
	logInfo.mock.calls.filter((c) => String(c[1]).includes("fell through")).map((c) => c[0] as Record<string, unknown>);

function configure(extra: Record<string, string> = {}) {
	for (const k of Object.keys(configValues)) delete configValues[k];
	Object.assign(configValues, { KIWIX_URL: "http://kiwix:8080", KIWIX_BOOK: "wikipedia_en_top_mini" }, extra);
}

beforeEach(() => {
	logInfo.mockClear();
	fallThroughInc.mockClear();
});
afterEach(() => {
	resetKiwixArchiveMeta();
	vi.unstubAllGlobals();
});

describe("WIKIPEDIA_CHAIN", () => {
	it("unset, it is today's order: live first, the archive after, and kiwix alone with KIWIX_MODE=only", () => {
		configure();
		expect(wikipediaChain()).toEqual(["wikipedia", "kiwix"]);
		configure({ KIWIX_MODE: "fallback" });
		expect(wikipediaChain()).toEqual(["wikipedia", "kiwix"]);
		configure({ KIWIX_MODE: "only" });
		expect(wikipediaChain()).toEqual(["kiwix"]);
		configure({ WIKIPEDIA_CHAIN: " Kiwix , bogus, kiwix,wikipedia" });
		expect(wikipediaChain()).toEqual(["kiwix", "wikipedia"]);
	});

	it("kiwix,wikipedia asks the archive first and leaves wikipedia.org alone while the archive has hits", async () => {
		configure({ WIKIPEDIA_CHAIN: "kiwix,wikipedia" });
		const asked = sources("hits", "hits");
		const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 3000 });
		expect(asked).toEqual(["kiwix"]);
		expect(res.sources.map((s) => s.url)).toContain("http://kiwix:8080/content/wikipedia_en_top_mini/A/Eiffel_Tower");
		expect(fallThroughInc).not.toHaveBeenCalled();
	});

	it("kiwix,wikipedia calls wikipedia.org when the archive finds nothing, and logs and counts the hand-off", async () => {
		configure({ WIKIPEDIA_CHAIN: "kiwix,wikipedia" });
		const asked = sources("empty", "hits");
		await openSearch("eiffel tower", { perEngineTimeoutMs: 3000 });
		expect(asked).toEqual(["kiwix", "wikipedia"]);
		expect(fallThroughLogs()).toEqual([expect.objectContaining({ piece: "wikipedia", step: "kiwix", next: "wikipedia", reason: "no-results" })]);
		expect(fallThroughInc).toHaveBeenCalledExactlyOnceWith({ piece: "wikipedia", step: "kiwix", reason: "no-results" });
	});

	it("kiwix,wikipedia calls wikipedia.org when the archive errors, with the reason error", async () => {
		configure({ WIKIPEDIA_CHAIN: "kiwix,wikipedia" });
		const asked = sources("error", "hits");
		await openSearch("eiffel tower", { perEngineTimeoutMs: 3000 });
		expect(asked).toEqual(["kiwix", "wikipedia"]);
		expect(fallThroughInc).toHaveBeenCalledExactlyOnceWith({ piece: "wikipedia", step: "kiwix", reason: "error" });
	});

	it("wikipedia,kiwix hands an unreachable wikipedia.org to the archive with the reason unreachable", async () => {
		configure();
		const asked = sources("hits", "down");
		const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 3000 });
		expect(asked).toEqual(["wikipedia", "kiwix"]);
		expect(res.sources.map((s) => s.url)).toContain("http://kiwix:8080/content/wikipedia_en_top_mini/A/Eiffel_Tower");
		expect(fallThroughInc).toHaveBeenCalledExactlyOnceWith({ piece: "wikipedia", step: "wikipedia", reason: "unreachable" });
	});

	it("a chain that runs out gives no Wikipedia sources and asks nothing wider", async () => {
		configure({ WIKIPEDIA_CHAIN: "kiwix,wikipedia" });
		const asked = sources("empty", "empty");
		const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 3000 });
		expect(asked).toEqual(["kiwix", "wikipedia"]);
		expect(res.sources.filter((s) => /kiwix|wikipedia\.org/.test(s.url))).toEqual([]);
	});

	it("with SEARCH_LOCAL_ONLY on, kiwix,wikipedia never calls wikipedia.org, even when the archive finds nothing", async () => {
		configure({ WIKIPEDIA_CHAIN: "kiwix,wikipedia", SEARCH_LOCAL_ONLY: "true" });
		expect(wikipediaChain()).toEqual(["kiwix"]);
		const asked = sources("empty", "hits");
		await openSearch("eiffel tower", { perEngineTimeoutMs: 3000 });
		expect(asked).toEqual(["kiwix"]);
		expect(fallThroughInc).not.toHaveBeenCalled();
	});
});
