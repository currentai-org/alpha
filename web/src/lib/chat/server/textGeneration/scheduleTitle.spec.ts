// On a model on one local CPU server, the conversation title's model call starts only once the answer is
// done, so the two never share the cores; a hosted model's title still runs beside the answer, and a
// stopped turn on either still gets the prompt's first words.
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/models", () => ({
	models: [],
	defaultModel: { id: "test-model", name: "test-model" },
	taskModel: { id: "test-model", name: "test-model" },
}));

import { scheduleTitle } from "./title";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import type { Conversation } from "$lib/chat/types/Conversation";

// The id the bundled llama.cpp serves by default, which harnessProfiles.ts gives the CPU row.
const LOCAL_CPU_MODEL = "qwen2.5-0.5b-instruct";
const HOSTED_MODEL = "mistral-large-2512";

const conv = {
	title: "New Chat",
	messages: [
		{ id: "u1", from: "user", content: "Tell me a very long story about a lighthouse keeper" },
		{ id: "a1", from: "assistant", content: "" },
	],
} as unknown as Conversation;

/** A title generator that records when its body (the model call) starts. */
function recordedTitle(log: string[]): AsyncGenerator<MessageUpdate, undefined, undefined> {
	return (async function* () {
		log.push("title call started");
		yield { type: MessageUpdateType.Title, title: "Lighthouse story", source: "model" } as MessageUpdate;
		return undefined;
	})();
}

async function drain(gen: AsyncGenerator<MessageUpdate, undefined, undefined>) {
	const out: MessageUpdate[] = [];
	for await (const u of gen) out.push(u);
	return out;
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("scheduleTitle", () => {
	it("starts a local CPU model's title call only after the answer is done", async () => {
		const log: string[] = [];
		const answered = new AbortController();
		const run = drain(scheduleTitle(recordedTitle(log), LOCAL_CPU_MODEL, answered.signal, new AbortController().signal, conv));
		await tick();
		expect(log).toEqual([]);
		log.push("answer done");
		answered.abort();
		expect(await run).toEqual([{ type: MessageUpdateType.Title, title: "Lighthouse story", source: "model" }]);
		expect(log).toEqual(["answer done", "title call started"]);
	});

	it("starts a hosted model's title call beside the answer", async () => {
		const log: string[] = [];
		const answered = new AbortController();
		const run = drain(scheduleTitle(recordedTitle(log), HOSTED_MODEL, answered.signal, new AbortController().signal, conv));
		await tick();
		expect(log).toEqual(["title call started"]);
		answered.abort();
		await run;
	});

	it("titles a local CPU turn stopped before its answer with the prompt's first five words", async () => {
		const log: string[] = [];
		const stopped = new AbortController();
		const run = drain(scheduleTitle(recordedTitle(log), LOCAL_CPU_MODEL, new AbortController().signal, stopped.signal, conv));
		stopped.abort();
		expect(await run).toEqual([
			{ type: MessageUpdateType.Title, title: "Tell me a very long", source: "generation-failed" },
		]);
		expect(log).toEqual([]);
	});
});
