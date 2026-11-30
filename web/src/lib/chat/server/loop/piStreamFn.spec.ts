import { describe, expect, it } from "vitest";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";
import { chunksToPiStream, sideFields } from "./piStreamFn";

type Chunk = TextGenerationStreamOutputSimplified;
const ORIGIN = { api: "openai-completions", provider: "mistral", model: "mistral-large-2512" } as const;

const text = (t: string): Chunk => ({ token: { id: 0, text: t, logprob: 0, special: false }, generated_text: null, details: null });
const end = (extra: Partial<Chunk> = {}): Chunk => ({
	token: { id: 1, text: "", logprob: 0, special: true },
	generated_text: null,
	details: null,
	...extra,
});

async function* from(chunks: Chunk[], fail?: Error): AsyncGenerator<Chunk> {
	for (const c of chunks) yield c;
	if (fail) throw fail;
}

async function drain(chunks: Chunk[], opts: { fail?: Error; signal?: AbortSignal } = {}) {
	const side: Partial<Chunk>[] = [];
	const stream = chunksToPiStream(async () => from(chunks, opts.fail), ORIGIN as never, (s) => side.push(s), opts.signal);
	const events: AssistantMessageEvent[] = [];
	for await (const e of stream) events.push(e);
	return { events, side, result: await stream.result() };
}

describe("a model request's chunks reach Pi's loop as its events", () => {
	it("streamed text arrives as deltas and ends the message on stop with the whole text", async () => {
		const { events, result } = await drain([text("Hel"), text("lo."), end()]);
		expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { delta: string }).delta)).toEqual(["Hel", "lo."]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Hello." }]);
	});

	it("a request that ends in tool calls ends on toolUse with each call's arguments as an object", async () => {
		const { result } = await drain([
			end({ toolCalls: [{ id: "c1", name: "web_search", arguments: '{"query":"tides"}' }] }),
		]);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toEqual([{ type: "toolCall", id: "c1", name: "web_search", arguments: { query: "tides" } }]);
	});

	it("argument text that is not a JSON object becomes empty arguments, for the tool's schema to refuse", async () => {
		const { result } = await drain([end({ toolCalls: [{ id: "c1", name: "calculate", arguments: "2+2" }] })]);
		expect(result.content).toEqual([{ type: "toolCall", id: "c1", name: "calculate", arguments: {} }]);
	});

	it("a stream cut off by the model's token cap ends on length", async () => {
		const { result } = await drain([text("a"), end({ details: { finish_reason: "length" } as never })]);
		expect(result.stopReason).toBe("length");
	});

	it("a request that fails mid-answer ends as an error event inside the stream, never a throw", async () => {
		const { events, result } = await drain([text("par")], { fail: new Error("terminated") });
		expect(events.at(-1)?.type).toBe("error");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("terminated");
		expect(result.content).toEqual([{ type: "text", text: "par" }]);
	});

	it("a failure after the person stopped the turn ends as aborted", async () => {
		const ctl = new AbortController();
		ctl.abort();
		const { result } = await drain([], { fail: new Error("aborted"), signal: ctl.signal });
		expect(result.stopReason).toBe("aborted");
	});

	it("what Pi has no event for (a failover, search progress) goes to the side channel as it arrives", async () => {
		const failover = { from: "a", to: "b", reason: "unavailable" } as never;
		const { side } = await drain([{ ...text("x"), failover }, { ...end(), searchProgress: { n: 1, sources: 3 } }]);
		expect(side).toEqual([{ failover }, { searchProgress: { n: 1, sources: 3 } }]);
	});

	it("a plain text chunk has nothing for the side channel", () => {
		expect(sideFields(text("x"))).toBeUndefined();
	});
});
