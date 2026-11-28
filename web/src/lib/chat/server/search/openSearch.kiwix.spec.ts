import { describe, it, expect, vi, afterEach } from "vitest";

const { configValues } = vi.hoisted(() => ({ configValues: {} as Record<string, string> }));
vi.mock("$lib/chat/server/config", () => ({ config: configValues }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("./entityCorrection", () => ({ correctEntityQuery: vi.fn().mockResolvedValue(undefined) }));

import { openSearch, parseKiwixSearch, kiwixCanonicalUrl, numberWebSources, resetKiwixArchiveMeta } from "./openSearch";

// The shape kiwix-serve's GET /search?format=xml returns (libkiwix static/templates/search_result.xml):
// the snippet is HTML with the matched words in <b>, and the link is a path on the server.
const KIWIX_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <channel>
    <title>Search: eiffel tower</title>
    <item>
      <title>Eiffel Tower</title>
      <link>/content/wikipedia_en_top_mini/A/Eiffel_Tower</link>
        <description>The <b>Eiffel</b> <b>Tower</b> is a wrought-iron lattice tower on the Champ de Mars in Paris, France &amp; ...</description>
      <book><title>Wikipedia</title></book>
      <wordCount>1200</wordCount>
    </item>
    <item>
      <title>Eiffel Tower</title>
      <link>/content/wikipedia_en_top_mini/A/Eiffel_Tower</link>
      <description>the same article again</description>
    </item>
  </channel>
</rss>`;

function stubFetch() {
	return vi.fn(async (input: unknown) => {
		const u = String(input);
		const text = u.startsWith("http://kiwix:8080/search") ? KIWIX_FEED : "{}";
		return { ok: true, status: 200, json: async () => JSON.parse(text === KIWIX_FEED ? "{}" : text), text: async () => text } as unknown as Response;
	});
}

afterEach(() => {
	resetKiwixArchiveMeta();
	for (const k of Object.keys(configValues)) delete configValues[k];
	vi.unstubAllGlobals();
});

describe("Wikipedia search from a local Kiwix archive", () => {
	it("parseKiwixSearch turns kiwix-serve's feed into one plain-text Wikipedia source per article, linked on the public base", () => {
		const got = parseKiwixSearch(KIWIX_FEED, "http://localhost:8081");
		expect(got).toEqual([
			{
				title: "Eiffel Tower",
				url: "http://localhost:8081/content/wikipedia_en_top_mini/A/Eiffel_Tower",
				snippet: "The Eiffel Tower is a wrought-iron lattice tower on the Champ de Mars in Paris, France &",
				engine: "Wikipedia",
			},
		]);
	});

	it("parseKiwixSearch leaves no tag in a snippet, including one spelled with entities", () => {
		const xml = `<rss><channel><item><title>T</title><link>/content/b/A/T</link><description>a &lt;script&gt;alert(1)&lt;/script&gt; <b>b</b></description></item></channel></rss>`;
		const [c] = parseKiwixSearch(xml, "http://localhost:8081");
		expect(c.snippet).not.toMatch(/[<>]/);
		expect(c.snippet).toContain("alert(1)");
	});

	it("with KIWIX_URL and KIWIX_BOOK set, openSearch asks kiwix-serve for that archive and never wikipedia.org", async () => {
		configValues.KIWIX_URL = "http://kiwix:8080/";
		configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
		configValues.KIWIX_MODE = "only";
		configValues.KIWIX_PUBLIC_URL = "http://localhost:8081";
		const fetchMock = stubFetch();
		vi.stubGlobal("fetch", fetchMock);
		const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 500 });
		const urls = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0])));
		expect(urls.some((u) => u.hostname === "wikipedia.org" || u.hostname.endsWith(".wikipedia.org"))).toBe(false);
		const asked = urls.filter((u) => u.host === "kiwix:8080" && u.pathname === "/search");
		expect(asked.length).toBeGreaterThan(0);
		expect(asked[0].pathname).toBe("/search");
		expect(asked[0].searchParams.get("books.name")).toBe("wikipedia_en_top_mini");
		expect(asked[0].searchParams.get("format")).toBe("xml");
		const fromKiwix = res.sources.filter((s) => s.url.startsWith("http://localhost:8081/content/"));
		expect(fromKiwix.map((s) => s.title)).toContain("Eiffel Tower");
	});

	it("with KIWIX_URL unset, openSearch sends nothing to a Kiwix host (Wikipedia search behaves as before)", async () => {
		const fetchMock = stubFetch();
		vi.stubGlobal("fetch", fetchMock);
		await openSearch("eiffel tower", { perEngineTimeoutMs: 500 });
		const urls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]));
		expect(urls.some((u) => u.includes("kiwix"))).toBe(false);
	});

	it("when the whole question matches nothing, searchKiwix asks shorter runs of its words and cites the article whose title the question names", async () => {
		configValues.KIWIX_URL = "http://kiwix:8080";
		configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
		configValues.KIWIX_MODE = "only";
		// Like libzim: every word must match. A long run with "web" in it matches only a page that mentions
		// every word in passing; the article itself answers only the shorter runs.
		const feed = (title: string, path: string) =>
			`<rss><channel><item><title>${title}</title><link>/content/wikipedia_en_top_mini/A/${path}</link><description>text</description></item></channel></rss>`;
		const fetchMock = vi.fn(async (input: unknown) => {
			const u = new URL(String(input));
			const p = (u.searchParams.get("pattern") ?? "").toLowerCase();
			let text = u.host === "kiwix:8080" ? "<rss><channel></channel></rss>" : "{}";
			if (u.host === "kiwix:8080" && !p.includes("search") && p.includes("eiffel"))
				text = p.includes("web") ? feed("List of tallest structures in Paris", "Tall") : feed("Eiffel Tower", "Eiffel_Tower");
			return { ok: true, status: 200, json: async () => ({}), text: async () => text } as unknown as Response;
		});
		vi.stubGlobal("fetch", fetchMock);
		const res = await openSearch("Search the web: where is the Eiffel Tower?", { perEngineTimeoutMs: 2000 });
		const asked = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0]))).filter((u) => u.host === "kiwix:8080" && u.pathname === "/search");
		expect(asked.length).toBeGreaterThan(1);
		expect(asked.length).toBeLessThanOrEqual(41);
		const fromKiwix = res.sources.filter((s) => s.url.includes("/content/wikipedia_en_top_mini/"));
		expect(fromKiwix[0]?.url).toBe("http://kiwix:8080/content/wikipedia_en_top_mini/A/Eiffel_Tower");
	});

	it("kiwixCanonicalUrl names the wiki page an mwoffliner archive copies, and nothing for any other archive", () => {
		const meta = { source: "en.wikipedia.org", scraper: "mwoffliner 2.0.0", date: "2026-09-14" };
		const link = "/content/wikipedia_en_top_mini/Eiffel_Tower";
		expect(kiwixCanonicalUrl(link, "wikipedia_en_top_mini", meta)).toBe("https://en.wikipedia.org/wiki/Eiffel_Tower");
		expect(kiwixCanonicalUrl(link, "wikipedia_en_top_mini", { ...meta, source: undefined })).toBeUndefined();
		expect(kiwixCanonicalUrl(link, "wikipedia_en_top_mini", { ...meta, scraper: "zimit 2.1" })).toBeUndefined();
		expect(kiwixCanonicalUrl(link, "wikipedia_en_top_mini", { ...meta, source: "evil.example/x?" })).toBeUndefined();
	});

	it("a Kiwix source reaches the turn with the archive's public page and date beside its local link", async () => {
		configValues.KIWIX_URL = "http://kiwix:8080";
		configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
		configValues.KIWIX_MODE = "only";
		configValues.KIWIX_PUBLIC_URL = "http://192.168.1.20:8081";
		const meta: Record<string, string> = { Source: "en.wikipedia.org", Date: "2026-09-14", Scraper: "mwoffliner 2.0.0" };
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown) => {
				const u = new URL(String(input));
				const m = /^\/raw\/wikipedia_en_top_mini\/meta\/(\w+)$/.exec(u.pathname);
				if (u.host === "kiwix:8080" && m)
					return { ok: m[1] in meta, status: m[1] in meta ? 200 : 404, text: async () => meta[m[1]] ?? "" } as unknown as Response;
				const text = u.host === "kiwix:8080" && u.pathname === "/search" ? KIWIX_FEED : "{}";
				return { ok: true, status: 200, json: async () => ({}), text: async () => text } as unknown as Response;
			})
		);
		const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 1000 });
		const cand = res.sources.find((s) => s.url.includes("/content/wikipedia_en_top_mini/"));
		expect(cand?.url).toBe("http://192.168.1.20:8081/content/wikipedia_en_top_mini/A/Eiffel_Tower");
		expect(cand?.canonicalUrl).toBe("https://en.wikipedia.org/wiki/A/Eiffel_Tower");
		expect(cand?.asOf).toBe("2026-09-14");
		const [numbered] = numberWebSources(cand ? [cand] : [], 0).sources;
		expect(numbered.canonicalUrl).toBe("https://en.wikipedia.org/wiki/A/Eiffel_Tower");
	});

	describe("KIWIX_MODE fallback (the default)", () => {
		const fetchWith = (wikipedia: "up" | "down") =>
			vi.fn(async (input: unknown) => {
				const u = new URL(String(input));
				if (u.hostname.endsWith(".wikipedia.org")) {
					if (wikipedia === "down") throw new TypeError("fetch failed");
					return {
						ok: true,
						status: 200,
						json: async () => ({ query: { pages: { 1: { title: "Eiffel Tower", extract: "Live text.", index: 1 } } } }),
						text: async () => "",
					} as unknown as Response;
				}
				const text = u.host === "kiwix:8080" && u.pathname === "/search" ? KIWIX_FEED : "";
				return { ok: u.host !== "kiwix:8080" || u.pathname === "/search", status: 200, json: async () => ({}), text: async () => text } as unknown as Response;
			});

		it("asks live Wikipedia and leaves the archive alone while wikipedia.org answers", async () => {
			configValues.KIWIX_URL = "http://kiwix:8080";
			configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
			const fetchMock = fetchWith("up");
			vi.stubGlobal("fetch", fetchMock);
			await openSearch("eiffel tower", { perEngineTimeoutMs: 1000 });
			const hosts = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0])).host);
			expect(hosts.some((h) => h.endsWith(".wikipedia.org"))).toBe(true);
			expect(hosts).not.toContain("kiwix:8080");
		});

		it("answers from the archive when wikipedia.org cannot be reached", async () => {
			configValues.KIWIX_URL = "http://kiwix:8080";
			configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
			vi.stubGlobal("fetch", fetchWith("down"));
			const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 1000 });
			expect(res.sources.map((s) => s.url)).toContain("http://kiwix:8080/content/wikipedia_en_top_mini/A/Eiffel_Tower");
		});
	});
});
