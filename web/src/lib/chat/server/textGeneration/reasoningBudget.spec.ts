/**
 * A reasoning model that spends its whole output cap thinking still answers.
 *
 * The provider here is a fake chat-completions stream fed through the real stream adapter
 * (openAIChatToTextGenerationStream), so the `length` finish and its `truncated` flag are the ones a
 * real lane produces. The first request streams reasoning inside an unclosed `<think>` and stops on
 * `length`; without an answer pass the turn ends on reasoning alone and the reader sees "No answer was
 * produced for this message.".
 */
import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import type { EndpointParameters, TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";
import type { Conversation } from "$lib/chat/types/Conversation";
import type { ProcessedModel } from "$lib/chat/server/models";
import { visibleAnswerText } from "$lib/chat/utils/continueAnswer";
import { openAIChatToTextGenerationStream } from "$lib/chat/server/endpoints/openai/openAIChatToTextGenerationStream";
import { DEFAULT_ANSWER_RESERVE } from "$lib/chat/server/endpoints/openai/endpointOai";

vi.mock("$lib/chat/server/database", () => ({
	collections: {
		abortedGenerations: {
			find: () => ({ sort: () => ({ toArray: async () => [] }) }),
		},
	},
}));

import { generate } from "./generate";

type Chunk = { model?: string; choices: { delta: { content?: string }; finish_reason: string | null }[] };

/** One provider response: its deltas, then the finish reason on the last. */
function providerStream(deltas: string[], finish: "length" | "stop"): AsyncGenerator<TextGenerationStreamOutputSimplified> {
	async function* chunks(): AsyncGenerator<Chunk> {
		for (const [i, content] of deltas.entries()) {
			yield { model: "reasoning-model", choices: [{ delta: { content }, finish_reason: i === deltas.length - 1 ? finish : null }] };
		}
	}
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the fixture carries only the chunk fields the adapter reads
	return openAIChatToTextGenerationStream(chunks() as any) as AsyncGenerator<TextGenerationStreamOutputSimplified>;
}

/** A provider whose first request reasons to the cap, and whose later requests answer. */
function reasoningToTheCap() {
	const calls: EndpointParameters[] = [];
	const endpoint = async (params: EndpointParameters) => {
		calls.push(params);
		return calls.length === 1
			? providerStream(["<think>The question asks what changed.", " Weighing each source in turn,", " and then"], "length")
			: providerStream(["Linux 7.3 added a sandboxing mechanism [1]."], "stop");
	};
	return { calls, endpoint };
}

async function run(endpoint: unknown): Promise<MessageUpdate[]> {
	const ctx = {
		model: { id: "reasoning-model", multimodal: false, parameters: {} } as unknown as ProcessedModel,
		endpoint,
		conv: { _id: new ObjectId() } as Conversation,
		messages: [{ from: "user", content: "What changed in the latest Linux kernel release? Cite sources." }],
		promptedAt: new Date(),
		ip: "127.0.0.1",
		forceMultimodal: false,
		locals: undefined,
		abortController: new AbortController(),
	} as unknown as Parameters<typeof generate>[0];
	const out: MessageUpdate[] = [];
	for await (const u of generate(ctx)) out.push(u);
	return out;
}

describe("a turn whose reasoning uses up the output cap still ends with an answer", () => {
	it("never ends on reasoning alone: the final answer has text outside the reasoning block", async () => {
		const { endpoint } = reasoningToTheCap();
		const updates = await run(endpoint);
		const final = updates.find((u) => u.type === MessageUpdateType.FinalAnswer) as
			| { text: string; truncated?: boolean }
			| undefined;
		expect(final, "the turn sent no final answer").toBeDefined();
		expect(
			visibleAnswerText(final!.text).trim(),
			'the reader would see "No answer was produced for this message."'
		).not.toBe("");
		expect(final!.text).toContain("Linux 7.3 added a sandboxing mechanism [1].");
		expect(final!.truncated, "the answer pass finished, so the answer is not cut").toBeFalsy();
		// The route's output screen rebuilds the answer from Stream tokens, so the answer must stream too,
		// after a `</think>` that closes the reasoning the cap left open.
		const streamed = updates
			.filter((u) => u.type === MessageUpdateType.Stream)
			.map((u) => (u as { token: string }).token)
			.join("");
		expect(visibleAnswerText(streamed).trim()).toBe("Linux 7.3 added a sandboxing mechanism [1].");
		expect(streamed).toContain("</think>");
	});

	it("asks for the answer with the reasoning already done, no more reasoning, no tools and a full answer budget", async () => {
		const { calls, endpoint } = reasoningToTheCap();
		await run(endpoint);
		expect(calls).toHaveLength(2);
		const answerPass = calls[1];
		expect(answerPass.answerFromReasoning).toContain("Weighing each source in turn");
		expect(answerPass.answerFromReasoning).not.toContain("<think>");
		expect(answerPass.reasoningEffort).toBe("none");
		expect(answerPass.nativeTools).toBeUndefined();
		expect(answerPass.calculateTool).toBeUndefined();
		expect(answerPass.generateSettings?.max_tokens ?? 0).toBeGreaterThanOrEqual(DEFAULT_ANSWER_RESERVE);
		// The same history as the first request, so the provider's prefix cache covers it.
		expect(answerPass.messages).toEqual(calls[0].messages);
	});

	it("makes no second request when the first one answered", async () => {
		const calls: EndpointParameters[] = [];
		const endpoint = async (params: EndpointParameters) => {
			calls.push(params);
			return providerStream(["<think>Short.</think>", "An answer."], "length");
		};
		const updates = await run(endpoint);
		expect(calls).toHaveLength(1);
		const final = updates.find((u) => u.type === MessageUpdateType.FinalAnswer) as { text: string; truncated?: boolean };
		expect(final.text).toBe("<think>Short.</think>An answer.");
		expect(final.truncated).toBe(true);
	});
});
