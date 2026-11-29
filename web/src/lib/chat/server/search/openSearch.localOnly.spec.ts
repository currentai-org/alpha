import { describe, it, expect, vi, afterEach } from "vitest";

const { configValues } = vi.hoisted(() => ({ configValues: {} as Record<string, string> }));
vi.mock("$lib/chat/server/config", () => ({ config: configValues }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("./entityCorrection", () => ({ correctEntityQuery: vi.fn().mockResolvedValue(undefined) }));

import { retrieveWeb, resetKiwixArchiveMeta } from "./openSearch";

const KIWIX_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><item>
  <title>Eiffel Tower</title>
  <link>/content/wikipedia_en_top_mini/A/Eiffel_Tower</link>
  <description>The <b>Eiffel</b> <b>Tower</b> is a wrought-iron lattice tower in Paris.</description>
</item></channel></rss>`;

// Every engine answers with nothing but a well-formed empty body; only the hosts asked matter here.
function recordingFetch() {
	const hosts: string[] = [];
	const fn = vi.fn(async (input: unknown) => {
		const u = new URL(String(input));
		hosts.push(u.host);
		const text = u.host === "kiwix:8080" && u.pathname === "/search" ? KIWIX_FEED : "{}";
		return { ok: true, status: 200, json: async () => ({}), text: async () => text } as unknown as Response;
	});
	return { fn, hosts };
}

// A budget for every engine the fan-out has, so the query would route to all of them.
const EVERY_ENGINE = { wikipedia: 4, wikinews: 2, firecrawl: 2, openalex: 2, arxiv: 2, huggingface: 2, perEngineTimeoutMs: 1000 };

function configure(localOnly: boolean) {
	for (const k of Object.keys(configValues)) delete configValues[k];
	configValues.KIWIX_URL = "http://kiwix:8080";
	configValues.KIWIX_BOOK = "wikipedia_en_top_mini";
	configValues.SEARXNG_URL = "http://searxng.example:8080";
	if (localOnly) configValues.SEARCH_LOCAL_ONLY = "true";
}

afterEach(() => {
	resetKiwixArchiveMeta();
	vi.unstubAllGlobals();
});

describe("SEARCH_LOCAL_ONLY", () => {
	it("without it, a query with a budget for every engine reaches hosts off the machine", async () => {
		configure(false);
		const { fn, hosts } = recordingFetch();
		vi.stubGlobal("fetch", fn);
		await retrieveWeb("eiffel tower", EVERY_ENGINE);
		expect(new Set(hosts.filter((h) => h !== "kiwix:8080")).size).toBeGreaterThan(2);
	});

	it("with it on, the same query asks only the local Kiwix archive and still cites it", async () => {
		configure(true);
		const { fn, hosts } = recordingFetch();
		vi.stubGlobal("fetch", fn);
		const res = await retrieveWeb("eiffel tower", EVERY_ENGINE);
		expect(hosts.length).toBeGreaterThan(0);
		expect([...new Set(hosts)]).toEqual(["kiwix:8080"]);
		expect(res.merged.map((s) => s.url)).toContain("http://kiwix:8080/content/wikipedia_en_top_mini/A/Eiffel_Tower");
	});
});
