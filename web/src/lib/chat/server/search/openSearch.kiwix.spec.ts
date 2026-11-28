import { describe, it, expect, vi, afterEach } from "vitest";

const { configValues } = vi.hoisted(() => ({ configValues: {} as Record<string, string> }));
vi.mock("$lib/chat/server/config", () => ({ config: configValues }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("./entityCorrection", () => ({ correctEntityQuery: vi.fn().mockResolvedValue(undefined) }));

import { openSearch, parseKiwixSearch } from "./openSearch";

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

	it("with KIWIX_URL and KIWIX_BOOK set, openSearch asks kiwix-serve for that archive and never wikipedia.org", async () => {
		configValues.KIWIX_URL = "http://kiwix:8080/";
		configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
		configValues.KIWIX_PUBLIC_URL = "http://localhost:8081";
		const fetchMock = stubFetch();
		vi.stubGlobal("fetch", fetchMock);
		const res = await openSearch("eiffel tower", { perEngineTimeoutMs: 500 });
		const urls = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0])));
		expect(urls.some((u) => u.hostname.endsWith("wikipedia.org"))).toBe(false);
		const asked = urls.filter((u) => u.host === "kiwix:8080");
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

	it("when the whole question matches nothing, searchKiwix retries the longest runs of its words and cites what they find", async () => {
		configValues.KIWIX_URL = "http://kiwix:8080";
		configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
		// Like libzim: every word must match, and only "where is the Eiffel Tower" or shorter does.
		const fetchMock = vi.fn(async (input: unknown) => {
			const u = new URL(String(input));
			const hit = u.host === "kiwix:8080" && !/search|web/i.test(u.searchParams.get("pattern") ?? "") && /eiffel/i.test(u.searchParams.get("pattern") ?? "");
			const text = hit ? KIWIX_FEED : u.host === "kiwix:8080" ? "<rss><channel></channel></rss>" : "{}";
			return { ok: true, status: 200, json: async () => ({}), text: async () => text } as unknown as Response;
		});
		vi.stubGlobal("fetch", fetchMock);
		const res = await openSearch("Search the web: where is the Eiffel Tower?", { perEngineTimeoutMs: 2000 });
		const asked = fetchMock.mock.calls.map((c) => new URL(String((c as unknown[])[0]))).filter((u) => u.host === "kiwix:8080");
		expect(asked.length).toBeGreaterThan(1);
		expect(asked.length).toBeLessThanOrEqual(13);
		expect(res.sources.map((s) => s.url)).toContain("http://kiwix:8080/content/wikipedia_en_top_mini/A/Eiffel_Tower");
	});
});
