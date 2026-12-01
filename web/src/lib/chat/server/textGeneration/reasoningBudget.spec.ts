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
type Response = { deltas: string[]; finish: "length" | "stop" } | "throws";

/** One provider response: its deltas, then the finish reason on the last. */
function providerStream({ deltas, finish }: { deltas: string[]; finish: "length" | "stop" }) {
	async function* chunks(): AsyncGenerator<Chunk> {
		yield { model: "reasoning-model", choices: [{ delta: {}, finish_reason: null }] };
		for (const [i, content] of deltas.entries()) {
			yield { model: "reasoning-model", choices: [{ delta: { content }, finish_reason: i === deltas.length - 1 ? finish : null }] };
		}
		if (deltas.length === 0) yield { model: "reasoning-model", choices: [{ delta: {}, finish_reason: finish }] };
	}
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the fixture carries only the chunk fields the adapter reads
	return openAIChatToTextGenerationStream(chunks() as any) as AsyncGenerator<TextGenerationStreamOutputSimplified>;
}

const SPENT: Response = { deltas: ["<think>The question asks what changed.", " Weighing each source in turn,", " and then"], finish: "length" };
const ANSWER: Response = { deltas: ["Linux 7.3 added a sandboxing mechanism [1].\n"], finish: "stop" };

/** A provider that sends `responses` in order, one per request, and records each request. */
function provider(...responses: Response[]) {
	const calls: EndpointParameters[] = [];
	const endpoint = async (params: EndpointParameters) => {
		const next = responses[calls.length] ?? ANSWER;
		calls.push(params);
		if (next === "throws") throw new Error("503 Service Unavailable");
		return providerStream(next);
	};
	return { calls, endpoint };
}

type Extra = Partial<Parameters<typeof generate>[0]>;

async function run(endpoint: unknown, extra: Extra = {}, decodingOverride?: { max_tokens?: number }) {
	const ctx = {
		model: { id: "reasoning-model", multimodal: false, parameters: {} } as unknown as ProcessedModel,
		endpoint,
		conv: { _id: new ObjectId() } as Conversation,
		messages: [{ from: "user", content: "What changed in the latest Linux kernel release? Cite sources." }],
		promptedAt: new Date(),
		ip: "127.0.0.1",
		locals: undefined,
		abortController: new AbortController(),
		...extra,
	} as unknown as Parameters<typeof generate>[0];
	const updates: MessageUpdate[] = [];
	for await (const u of generate(ctx, undefined, decodingOverride)) updates.push(u);
	const final = updates.find((u) => u.type === MessageUpdateType.FinalAnswer) as { text: string; truncated?: boolean } | undefined;
	const tokens = updates.filter((u) => u.type === MessageUpdateType.Stream).map((u) => (u as { token: string }).token);
	return { final, tokens, streamed: tokens.join("") };
}

describe("a turn whose reasoning uses up the output cap still ends with an answer", () => {
	it("never ends on reasoning alone: the final answer has text outside the reasoning block", async () => {
		const { final, tokens, streamed } = await run(provider(SPENT, ANSWER).endpoint);
		expect(final, "the turn sent no final answer").toBeDefined();
		expect(visibleAnswerText(final!.text).trim(), 'the reader would see "No answer was produced for this message."').not.toBe("");
		expect(final!.text).toBe(
			"<think>The question asks what changed. Weighing each source in turn, and then</think>Linux 7.3 added a sandboxing mechanism [1]."
		);
		expect(final!.truncated, "the answer pass finished, so the answer is not cut").toBeUndefined();
		// The route's output screen rebuilds the answer from Stream tokens, so the answer streams too,
		// after a `</think>` that closes the reasoning the cap left open, and nothing else rides along.
		expect(streamed).toBe(`${final!.text}\n`);
		expect(tokens.slice(tokens.indexOf("</think>"))).toEqual(["</think>", "Linux 7.3 added a sandboxing mechanism [1].\n"]);
	});

	it("asks for the answer with the reasoning already done, no more reasoning, no tools and a full answer budget", async () => {
		const { calls, endpoint } = provider(SPENT, ANSWER);
		await run(endpoint);
		expect(calls).toHaveLength(2);
		const [first, answerPass] = calls;
		expect(answerPass.answerFromReasoning).toBe("The question asks what changed. Weighing each source in turn, and then");
		expect(answerPass.reasoningEffort).toBe("none");
		expect(answerPass.nativeTools).toBeUndefined();
		expect(answerPass.calculateTool).toBeUndefined();
		expect(answerPass.servesUserAnswer).toBe(true);
		expect(answerPass.isMultimodal).toBe(false);
		expect(answerPass.generateSettings?.max_tokens).toBe(DEFAULT_ANSWER_RESERVE);
		expect(answerPass.generateSettings?.temperature).toBe(first.generateSettings?.temperature);
		// The same history as the first request, so the provider's prefix cache covers it.
		expect(answerPass.messages).toEqual(first.messages);
		expect(answerPass.abortSignal).toBe(first.abortSignal);
		for (const key of ["laneRewrites", "turnDeadlineAt", "turnCeilingAt"] as const) expect(answerPass).not.toHaveProperty(key);
	});

	it("carries the turn's own settings into the answer pass", async () => {
		const { calls, endpoint } = provider(SPENT, ANSWER);
		const turnCeilingAt = () => 2;
		const laneRewrites = { lanes: [] };
		await run(endpoint, { forceMultimodal: true, turnDeadlineAt: 1, turnCeilingAt, laneRewrites } as Extra, { max_tokens: 20_000 });
		const answerPass = calls[1];
		expect(answerPass.isMultimodal).toBe(true);
		expect(answerPass.turnDeadlineAt).toBe(1);
		expect(answerPass.turnCeilingAt).toBe(turnCeilingAt);
		expect(answerPass.laneRewrites).toBe(laneRewrites);
		expect(answerPass.generateSettings?.max_tokens, "a larger cap the turn set is kept").toBe(20_000);
	});

	it("joins several reasoning blocks, leaving out empty ones, and closes nothing already closed", async () => {
		const { calls, endpoint } = provider({ deltas: ["<think> first </think><think> </think><think> second</think>"], finish: "length" }, ANSWER);
		const { final, streamed, tokens } = await run(endpoint);
		expect(calls[1].answerFromReasoning).toBe("first\n\nsecond");
		expect(tokens.slice(1)).toEqual(["<think> first </think><think> </think><think> second</think>", "Linux 7.3 added a sandboxing mechanism [1].\n"]);
		expect(final!.text).toBe("<think> first </think><think> </think><think> second</think>Linux 7.3 added a sandboxing mechanism [1].");
		expect(streamed.match(/<\/think>/g)).toHaveLength(3);
	});

	it("keeps the cut mark when the answer pass is cut too, or writes nothing", async () => {
		const cut = await run(provider(SPENT, { deltas: ["Linux 7.3 added"], finish: "length" }).endpoint);
		expect(cut.final!.truncated).toBe(true);
		expect(cut.final!.text.endsWith("</think>Linux 7.3 added")).toBe(true);
		const empty = await run(provider(SPENT, { deltas: [], finish: "stop" }).endpoint);
		expect(empty.final!.truncated).toBe(true);
		expect(empty.final!.text).toBe("<think>The question asks what changed. Weighing each source in turn, and then</think>");
	});

	it("when the answer pass fails, closes the open reasoning so the cut notice is what the reader sees", async () => {
		const open = await run(provider(SPENT, "throws").endpoint);
		expect(open.final).toEqual({
			type: MessageUpdateType.FinalAnswer,
			text: "<think>The question asks what changed. Weighing each source in turn, and then</think>",
			interrupted: false,
			truncated: true,
		});
		const closed = await run(provider({ deltas: ["<think>Done.</think>"], finish: "length" }, "throws").endpoint);
		expect(closed.final).toEqual({ type: MessageUpdateType.FinalAnswer, text: "<think>Done.</think>", interrupted: false, truncated: true });
	});

	it("keeps what the answer pass streamed before it failed, as a cut answer", async () => {
		let call = 0;
		const { final, streamed } = await run(async () => {
			if (call++ === 0) return providerStream(SPENT as { deltas: string[]; finish: "length" });
			return (async function* () {
				yield { token: { id: 1, text: "Linux 7.3 added ", logprob: 0, special: false }, generated_text: null, details: null };
				throw new TypeError("terminated");
			})();
		});
		expect(final).toMatchObject({ text: "<think>The question asks what changed. Weighing each source in turn, and then</think>Linux 7.3 added", truncated: true });
		expect(streamed.endsWith("</think>Linux 7.3 added ")).toBe(true);
	});

	it("makes no second request when the first one answered, stopped on its own, or handed off to an agent run", async () => {
		const answered = provider({ deltas: ["<think>Short.</think>", "An answer."], finish: "length" });
		const a = await run(answered.endpoint);
		expect(answered.calls).toHaveLength(1);
		expect(a.final).toMatchObject({ text: "<think>Short.</think>An answer.", truncated: true });

		const stopped = provider({ deltas: ["<think>Only thinking.</think>"], finish: "stop" });
		await run(stopped.endpoint);
		expect(stopped.calls).toHaveLength(1);

		const handoff = { calls: [] as EndpointParameters[] };
		await run(async (params: EndpointParameters) => {
			handoff.calls.push(params);
			return (async function* () {
				yield {
					token: { id: 0, text: "", logprob: 0, special: true },
					generated_text: "<think>Started the run",
					details: null,
					truncated: true,
					agentHandoff: true,
				} as unknown as TextGenerationStreamOutputSimplified;
			})();
		});
		expect(handoff.calls).toHaveLength(1);
	});
});
