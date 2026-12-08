import { describe, it, expect, vi, afterEach } from "vitest";

const { configValues } = vi.hoisted(() => ({ configValues: {} as Record<string, string> }));
vi.mock("$lib/chat/server/config", () => ({ config: configValues }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("./entityCorrection", () => ({ correctEntityQuery: vi.fn().mockResolvedValue(undefined) }));

import { MetricsServer } from "$lib/chat/server/metrics";
import { ARXIV_INTERVAL_MS, resetArxivPacing, searchArxiv, searchUserAgent, searchWikinews } from "./openSearch";

const EMPTY_FEED = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>`;

function stubFetch() {
	const calls: { url: string; at: number; agent: string | null }[] = [];
	const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), at: Date.now(), agent: new Headers(init?.headers).get("User-Agent") });
		return { ok: true, status: 200, json: async () => ({}), text: async () => EMPTY_FEED } as unknown as Response;
	});
	vi.stubGlobal("fetch", fetch);
	return calls;
}

afterEach(() => {
	resetArxivPacing();
	for (const k of Object.keys(configValues)) delete configValues[k];
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("every engine call tells the engine how to reach the operator", () => {
	it("a Wikinews search sends SEARCH_CONTACT in its User-Agent when the operator sets one", async () => {
		configValues.SEARCH_CONTACT = "ops@self-host.example";
		const calls = stubFetch();
		await searchWikinews("election", 3);
		expect(calls[0].url).toContain("wikinews.org/w/api.php");
		expect(calls[0].agent).toMatch(/^\S+\/\S+ \(open-knowledge search; ops@self-host\.example\)$/);
	});

	it("unset, the User-Agent still names a contact: the deployment's own", () => {
		expect(searchUserAgent()).toMatch(/\(open-knowledge search; contact@example\.test\)$/);
	});
});

describe("arXiv is asked at most once every three seconds", () => {
	it("a search inside the window skips arXiv without a request and counts the skip, and one after it asks again", async () => {
		vi.useFakeTimers();
		const calls = stubFetch();
		const arxiv = () => calls.filter((c) => c.url.startsWith("https://export.arxiv.org/"));
		await searchArxiv("transformers", 2);
		const skipped = MetricsServer.getMetrics().search.engineSkippedTotal;
		const before = (await skipped.get()).values.find((v) => v.labels.engine === "arxiv")?.value ?? 0;
		expect(await searchArxiv("diffusion", 2)).toEqual([]);
		expect(arxiv()).toHaveLength(1);
		expect((await skipped.get()).values.find((v) => v.labels.engine === "arxiv")?.value).toBe(before + 1);
		await vi.advanceTimersByTimeAsync(ARXIV_INTERVAL_MS);
		await searchArxiv("retrieval", 2);
		expect(arxiv()).toHaveLength(2);
		expect(arxiv()[1].at - arxiv()[0].at).toBeGreaterThanOrEqual(ARXIV_INTERVAL_MS);
	});
});
