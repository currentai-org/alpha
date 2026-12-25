import { describe, it, expect } from "vitest";
import { probeArxiv } from "./arxivLiveProbe";

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2406.01234v1</id>
    <published>2024-06-03T00:00:00Z</published>
    <title>An open source language model</title>
    <summary>We train a model and release its weights.</summary>
  </entry>
</feed>`;
const EMPTY_FEED = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>`;

const answers = (...responses: Response[]) => {
	let i = 0;
	return () => Promise.resolve(responses[Math.min(i++, responses.length - 1)]!);
};
const opts = { timeoutMs: 30_000, retryDelayMs: 0 };

describe("probeArxiv: the arXiv live contract check", () => {
	it("skips with a note naming arXiv and 429 when arXiv rate-limits both tries", async () => {
		const probe = await probeArxiv(answers(new Response("", { status: 429 })), opts);
		expect(probe).toEqual({ skip: expect.stringMatching(/arXiv answered 429/) });
	});

	it("checks the contract when the retry after a 429 answers 200", async () => {
		const probe = await probeArxiv(answers(new Response("", { status: 429 }), new Response(FEED)), opts);
		expect("entries" in probe && probe.entries[0]?.title).toBe("An open source language model");
	});

	it("skips with a note naming arXiv and the timeout when the call times out", async () => {
		const timeout = () => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
		const probe = await probeArxiv(timeout, opts);
		expect(probe).toEqual({ skip: "arXiv timed out after 30 s, so the contract was not checked" });
	});

	it("fails on a 200 with zero readable entries", async () => {
		await expect(probeArxiv(answers(new Response(EMPTY_FEED)), opts)).rejects.toThrow(/arXiv answered 200 but/);
	});

	it("fails on a 200 whose entries lack the fields search reads", async () => {
		const noSummary = FEED.replace(/<summary>.*<\/summary>/, "");
		await expect(probeArxiv(answers(new Response(noSummary)), opts)).rejects.toThrow(/arXiv answered 200 but/);
	});

	it("fails on any other status", async () => {
		await expect(probeArxiv(answers(new Response("", { status: 503 })), opts)).rejects.toThrow("arXiv answered 503");
	});

	it("fails on a network error that is not a timeout", async () => {
		await expect(probeArxiv(() => Promise.reject(new TypeError("fetch failed")), opts)).rejects.toThrow("fetch failed");
	});
});
