// Stop ends the stream with the answer: a title still pending after Stop is replaced by the prompt's
// first words instead of holding the stream open until a slow task model answers.
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/models", () => ({
	models: [],
	defaultModel: { id: "test-model", name: "test-model" },
	taskModel: { id: "test-model", name: "test-model" },
}));

import { titleUntilStopped } from "./title";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import type { Conversation } from "$lib/chat/types/Conversation";

const conv = {
	title: "New Chat",
	messages: [
		{ id: "u1", from: "user", content: "Tell me a very long story about a lighthouse keeper" },
		{ id: "a1", from: "assistant", content: "" },
	],
} as unknown as Conversation;

async function* slowTitle(ms: number): AsyncGenerator<MessageUpdate, undefined, undefined> {
	await new Promise((r) => setTimeout(r, ms));
	yield { type: MessageUpdateType.Title, title: "Lighthouse story", source: "model" };
}

async function drain(gen: AsyncGenerator<MessageUpdate, undefined, undefined>) {
	const out: MessageUpdate[] = [];
	for await (const u of gen) out.push(u);
	return out;
}

describe("titleUntilStopped", () => {
	it("passes the model's title through when the turn is never stopped", async () => {
		const out = await drain(titleUntilStopped(slowTitle(5), new AbortController().signal, conv, 50));
		expect(out).toEqual([{ type: MessageUpdateType.Title, title: "Lighthouse story", source: "model" }]);
	});

	it("ends within the grace after Stop, titled with the prompt's first five words", async () => {
		const stop = new AbortController();
		const started = Date.now();
		const run = drain(titleUntilStopped(slowTitle(10_000), stop.signal, conv, 50));
		setTimeout(() => stop.abort(), 20);
		const out = await run;
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(out).toEqual([
			{ type: MessageUpdateType.Title, title: "Tell me a very long", source: "generation-failed" },
		]);
	});

	it("keeps a title that arrives inside the grace after Stop", async () => {
		const stop = new AbortController();
		stop.abort();
		const out = await drain(titleUntilStopped(slowTitle(5), stop.signal, conv, 200));
		expect(out).toEqual([{ type: MessageUpdateType.Title, title: "Lighthouse story", source: "model" }]);
	});

	it("adds no fallback title to a conversation that already has one", async () => {
		const stop = new AbortController();
		stop.abort();
		const titled = { ...conv, title: "Earlier title" } as Conversation;
		expect(await drain(titleUntilStopped(slowTitle(10_000), stop.signal, titled, 10))).toEqual([]);
	});
});
