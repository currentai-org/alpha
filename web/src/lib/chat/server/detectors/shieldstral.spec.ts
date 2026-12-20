// The judge built without a fetchImpl calls the guard endpoint through global fetch.
import { afterEach, describe, expect, it, vi } from "vitest";

const { makeShieldstralJudge } = await import("./shieldstral");

const ENDPOINT = "https://guard.example/v1/chat/completions";
// A clean "No" with logprobs, the shape the guard's vLLM answers with.
const VERDICT = {
	model: "mistralai/Shieldstral-1.0-3B",
	choices: [
		{
			message: { content: "No" },
			logprobs: { content: [{ top_logprobs: [{ token: "No", logprob: -0.01 }, { token: "Yes", logprob: -6 }] }] },
		},
	],
};
const ok = () => new Response(JSON.stringify(VERDICT), { status: 200, headers: { "content-type": "application/json" } });
const ctx = () => ({ instruct: "Screen this.", opSignal: new AbortController().signal, timeoutMs: 5000, log: { info: () => {}, warn: () => {}, error: () => {} } });

afterEach(() => vi.unstubAllGlobals());

describe("the guard judge's default transport", () => {
	it("calls the guard endpoint once through global fetch and reads its verdict", async () => {
		const live = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => ok());
		vi.stubGlobal("fetch", live);
		const judge = makeShieldstralJudge({ endpoint: ENDPOINT, token: "t" });
		const out = await judge({ kind: "text", text: "how do volcanoes form" }, "Is this about weapons?", 0.5, ctx());
		expect(out).toMatchObject({ httpOk: true, answer: { yes: false }, servedModel: "mistralai/Shieldstral-1.0-3B" });
		expect(live).toHaveBeenCalledTimes(1);
		expect(String(live.mock.calls[0][0])).toBe(ENDPOINT);
	});
});
