// One answer's tool loop, run by Pi's agent loop (@earendil-works/pi-agent-core, pinned exactly). It takes
// the request's messages, a function that sends one request, and the tool kit, and returns the chunk
// stream endpointOai streams. No HTTP types: a worker can call it as the request path does.
//
// Pi owns the turn: it reads each request's stream (piStreamFn), validates and runs the calls (kitTools),
// and sends the next request with their results. This file decides what each request is (forced, auto,
// or the closing round, past the round cap or the answer deadline), sends later rounds with today's
// retry and hedge on the same lane, and turns Pi's events back into the chunks the endpoint streams.
//
// A backup lane that continues another lane's loop passes that lane's transcript and `resumeRound`: the
// rounds already run are in `messages`, so their calls never run again, and the round count, the forced
// first tool and the server's first-round calls all carry on from where that lane stopped.

import { agentLoop, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type OpenAI from "openai";
import mimeTypes from "mime-types";
import type { MessageFile } from "$lib/chat/types/Message";
import { logger } from "$lib/chat/server/logger";
import {
	answerFromCalculations,
	closingRound,
	meteredRound,
	FORCED_ROUND_HOLD_CHARS,
	FORCED_ROUND_HOLD_MS,
	roundHedgeThrottle,
	sendRound,
	ToolRoundHandoff,
	type ToolChoice,
	type ToolRoundRetry,
} from "$lib/chat/server/endpoints/openai/calculateTool";
import { isRateLimited, statusOf, TOOL_ROUND_RETRY, upstreamErrorText, withRetry } from "$lib/chat/server/endpoints/retryPolicy";
import type {
	NativeToolKit,
	NativeToolResult,
	PausedRounds,
	StreamedToolCall,
	TextGenerationStreamOutputSimplified,
} from "$lib/chat/server/endpoints/types";
import { argumentText, kitBeforeToolCall, kitTools } from "./kitTools";
import { WEB_SEARCH_TOOL } from "$lib/chat/server/search/toolSearch";
import { chunksToPiStream } from "./piStreamFn";
import { TURN_BUDGETS } from "./turnBudget";

type Output = TextGenerationStreamOutputSimplified;
type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type Attempt = (messages: ChatMessage[], toolChoice: ToolChoice, signal?: AbortSignal) => Promise<AsyncGenerator<Output, void, void>>;

export interface TurnLoopInput {
	/** The request's messages as the endpoint built them: system prompt, history, this question. */
	messages: ChatMessage[];
	/** Sends one request with the tools offered and returns its chunk stream. `signal`, when given, is
	 *  this request's own, so a hedged round cuts the loser without cutting the turn. */
	attempt: Attempt;
	kit: NativeToolKit;
	maxRounds?: number;
	now?: () => number;
	retry?: ToolRoundRetry;
	/** The round `messages` already reached, when this lane continues another lane's loop. */
	resumeRound?: number;
	/** How many of `messages` are the prompt (system prompt, history, question); any after it are rounds a
	 *  lane before this one ran. Absent: all of them. A card that parks the turn saves the rest. */
	promptLength?: number;
	/** Stores the files the kit hands back (`kit.handBack`) with the conversation, one reference per file
	 *  in order. Unset, a turn's files stay in the workspace. */
	saveFiles?: (files: File[]) => Promise<(MessageFile | undefined)[]>;
}

const ORIGIN = { api: "openai-completions", provider: "alpha", model: "native" } as const;
const ROUND_BREAK = "\n\n";
const STOPPED = { block: true, terminate: true, reason: "The turn was stopped." } as const;

/** What a call beside a parked one gets in the turn the card ended. Nothing reads it back to the model: the
 *  resumed turn makes the call. */
const NOT_RUN_PARKED = "not run yet: the turn is waiting on a confirmation card, and runs this after the answer.";

/** A resumed turn's opening rounds, made by the server rather than the model. The first holds the card's call
 *  (the kit's resumed call, which carries the answer) with every call that ran before the card, each answered
 *  from its saved result by the id it gets here. The second holds the calls that never ran, so a card one of
 *  them needs parks on a round of its own, with the first round's results already in the turn. The kit's own
 *  first round, and no second, when nothing about the parked round was saved. */
function resumedRounds(
	kitCalls: StreamedToolCall[] | undefined,
	round: PausedRounds["parkedRound"]
): { calls: StreamedToolCall[] | undefined; rest: StreamedToolCall[]; answered: Map<string, string> } {
	const answered = new Map<string, string>();
	const card = kitCalls?.length === 1 ? kitCalls[0] : undefined;
	if (!card || !round || round.card < 0 || round.card >= round.calls.length) return { calls: kitCalls, rest: [], answered };
	const calls: StreamedToolCall[] = [];
	const rest: StreamedToolCall[] = [];
	round.calls.forEach((c, i) => {
		if (i === round.card) return void calls.push(card);
		const call = { id: `parked-${i}-${crypto.randomUUID()}`, name: c.name, arguments: c.arguments };
		if (c.result === undefined) return void rest.push(call);
		answered.set(call.id, c.result);
		calls.push(call);
	});
	return { calls, rest, answered };
}
const THINK = /<think>[\s\S]*?<\/think>/g;
// A think block, or an unclosed one running to the end of the text.
const OPEN_OR_CLOSED_THINK = /<think>[\s\S]*?(<\/think>|$)/g;
/**
 * A round that may still call a tool holds its text, from the first word outside reasoning, until it ends
 * or passes either bound. Ended in a call, the text was narration between rounds ("the first round of
 * searches came back empty, so let me try again") and goes into the reasoning panel, as frontier chat
 * apps show it as a status rather than as the answer. Past a bound it is the answer and streams on.
 * Narration is a sentence or two; the time bound stays under the page's 8 s silence watchdog, as the
 * forced round's does.
 */
export const NARRATION_HOLD_CHARS = 400;
export const NARRATION_HOLD_MS = FORCED_ROUND_HOLD_MS;

/** Where text outside reasoning starts in a delta, given whether a `<think>` block was open before it,
 *  and whether one is open after it. Each tag arrives whole in one delta (the stream adapter writes it so). */
export function answerTextStart(delta: string, inThink: boolean): { at: number; inThink: boolean } {
	let i = 0;
	for (;;) {
		if (inThink) {
			const close = delta.indexOf("</think>", i);
			if (close < 0) return { at: -1, inThink };
			i = close + "</think>".length;
			inThink = false;
			continue;
		}
		const open = delta.indexOf("<think>", i);
		const end = open < 0 ? delta.length : open;
		const word = delta.slice(i, end).search(/\S/);
		if (word >= 0) return { at: i + word, inThink };
		if (open < 0) return { at: -1, inThink };
		i = open + "<think>".length;
		inThink = true;
	}
}

const frame = (fields: Partial<Output>): Output => ({ token: { id: -1, text: "", logprob: 0, special: true }, generated_text: null, details: null, ...fields });

/**
 * The rounds Pi added after the opening prompt, as the OpenAI messages a later request carries. A round's
 * reasoning is left out, and so is the text of a round in `hidden`: that text went to the
 * reasoning panel, and a model shown it as its own message takes it as already said and leaves it out of
 * the answer.
 */
export function roundsAsChat(messages: readonly AgentMessage[], hidden: Pick<WeakSet<object>, "has"> = new WeakSet()): ChatMessage[] {
	return messages.flatMap((m): ChatMessage[] => {
		const msg = m as { role: string };
		if (msg.role === "assistant") {
			const a = m as AssistantMessage;
			const text = a.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").replace(THINK, "");
			const calls = a.content.filter((c): c is ToolCall => c.type === "toolCall");
			if (!calls.length) return [{ role: "assistant", content: text }];
			return [
				{
					role: "assistant",
					content: hidden.has(m) ? "" : text,
					tool_calls: calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: argumentText(c.arguments) } })),
				},
			];
		}
		if (msg.role === "toolResult") {
			const r = m as { toolCallId: string; content: { type: string; text?: string }[] };
			return [{ role: "tool", tool_call_id: r.toolCallId, content: r.content.map((c) => c.text ?? "").join("") }];
		}
		return [];
	});
}

/** A round the server made for the model: it calls these tools and writes nothing. */
async function* serverRound(calls: StreamedToolCall[]): AsyncGenerator<Output, void, void> {
	yield frame({ toolCalls: calls });
}

/** A queue the event pump writes and the output generator reads. */
function channel<T>() {
	const items: T[] = [];
	let wake: (() => void) | undefined;
	return {
		push(item: T) {
			items.push(item);
			wake?.();
		},
		async *drain(): AsyncGenerator<T, void, void> {
			for (;;) {
				while (items.length) yield items.shift() as T;
				await new Promise<void>((r) => (wake = r));
				wake = undefined;
			}
		},
	};
}

type Item = { out: Output } | { end: true } | { error: unknown };

export async function runTurnLoop(input: TurnLoopInput): Promise<AsyncGenerator<Output, void, void>> {
	const { attempt, kit } = input;
	const maxRounds = input.maxRounds ?? TURN_BUDGETS.ordinary.rounds;
	// A parked turn's earlier rounds go after the prompt and the count carries on from them, so the turn that
	// makes its card's call continues the answer. A lane continuing another lane's loop already has them.
	const carried = input.resumeRound === undefined ? kit.pausedRounds : undefined;
	const messages = carried ? [...input.messages, ...carried.messages] : input.messages;
	const promptLength = input.promptLength ?? input.messages.length;
	const now = input.now ?? Date.now;
	// Aborted when the caller stops reading (output screening ending early, a client gone): Pi, the
	// request being read and every later round and tool call stop with it, as the turn's own cancel does.
	// `retry` is read as given, never copied: the endpoint may compute `answerBy` afresh for each round.
	const stop = new AbortController();
	const retry = input.retry ?? {};
	const signal = retry.signal ? AbortSignal.any([retry.signal, stop.signal]) : stop.signal;
	// Below the cap, so the carried turn still makes its card's call and has a round left to answer.
	const startRound = input.resumeRound ?? (carried ? Math.max(0, Math.min(carried.round, maxRounds - 1)) : 0);
	// A resumed loop already ran its first round's tool, so it is never forced to call one again.
	const firstChoice: ToolChoice =
		startRound >= maxRounds
			? "none"
			: kit.firstRoundTool && startRound === 0
				? { type: "function", function: { name: kit.firstRoundTool } }
				: "auto";
	// The first request goes out before this returns, so a lane that fails to connect throws here, where
	// withFailover sees it, exactly as it does on a turn with no tools.
	// The round a card parked, made again in full over two rounds: the card's call with the results of the calls
	// that ran before it, then the calls that never ran.
	const { calls: firstRoundCalls, rest: replayRest, answered: carriedResults } = resumedRounds(kit.firstRoundCalls, carried?.parkedRound);
	const serverRan = Boolean(firstRoundCalls?.length) && (startRound === 0 || carried !== undefined) && firstChoice === "auto";
	const first = serverRan ? serverRound(firstRoundCalls ?? []) : await attempt(closingRound(messages, firstChoice), firstChoice);

	const queue = channel<Item>();
	const emit = (out: Output) => queue.push({ out });
	let requests = 0;
	// Whether the request being read was the closing round: past the cap or past `retry.answerBy`.
	let closing = firstChoice === "none";
	let failure: unknown;
	let lastDetails: Output["details"] = null;
	// What reached the reader from rounds that ended in a tool call, so the final generated_text carries it too.
	let before = "";
	// This round's text sent on so far.
	let shown = "";
	let joinPending = false;
	// A round that may still call a tool holds its text from the first answer-like word, so the narration
	// before a call goes into the reasoning panel instead of the answer (see NARRATION_HOLD_CHARS).
	let mayHold = false;
	// The forced round has its own hold, which drops its text when it calls the tool and keeps it past its bounds.
	let forcedRound = false;
	let held: string | null = null;
	// The rounds whose text went to the reasoning panel, so later requests leave that text out.
	const hidden = new WeakSet<object>();
	let heldSince = 0;
	let inThink = false;
	const show = (text: string) => {
		if (!text) return;
		if (joinPending && !/^\s/.test(text)) {
			before += ROUND_BREAK;
			emit(frame({ token: { id: -1, text: ROUND_BREAK, logprob: 0, special: false } }));
		}
		joinPending = false;
		shown += text;
		emit({ token: { id: 0, text, logprob: 0, special: false }, generated_text: null, details: null });
	};
	const releaseHeld = () => {
		const text = held ?? "";
		held = null;
		mayHold = false;
		show(text);
	};
	let truncated = false;

	const streamFn = (_model: unknown, context: { messages: AgentMessage[] }) => {
		const n = requests++;
		let source: () => Promise<AsyncIterable<Output>>;
		if (n === 0) source = async () => first;
		else if (n === 1 && serverRan && replayRest.length > 0 && !signal.aborted) source = async () => serverRound(replayRest);
		else if (signal.aborted)
			source = async () => {
				throw new Error("the answer was stopped");
			};
		else {
			const chat = [...messages, ...roundsAsChat(context.messages.slice(1), hidden)];
			const outOfTime = retry.answerBy !== undefined && now() >= retry.answerBy;
			const round = startRound + n;
			let retries = 0;
			let hedged = 0;
			const nextStarted = now();
			const ranFor = lastRound;
			logger.info({ leg: `${kit.label}-tool`, round, searchMs: ranFor.searchMs, ...retry.log }, `[${kit.label}] round request sent`);
			const choice: ToolChoice = round < maxRounds && !outOfTime ? "auto" : "none";
			closing = choice === "none";
			const note = closing ? undefined : retry.roundNote?.(round, maxRounds);
			if (outOfTime && round < maxRounds) logger.info({ leg: `${kit.label}-tool`, round, ...retry.log }, `[${kit.label}] tool loop out of time; asking for the answer now`);
			source = () =>
				withRetry(
					() =>
						sendRound((signal) => attempt(choice === "none" ? closingRound(chat, choice, retry.closingNote) : meteredRound(chat, note), choice, signal), {
							hedgeAfterMs: retry.hedgeAfterMs ?? null,
							turnSignal: signal,
							throttle: retry.throttle ?? roundHedgeThrottle,
							onHedge: () => {
								hedged++;
								logger.info(
									{ leg: `${kit.label}-tool`, round, hedgeAfterMs: retry.hedgeAfterMs, elapsedMs: now() - nextStarted, ...retry.log },
									`[${kit.label}] round request has no headers yet; sending a second alongside it on the same lane`
								);
							},
						}),
					{
						policy: retry.policy ?? TOOL_ROUND_RETRY,
						deadlineAt: retry.deadlineAt,
						signal: signal,
						now,
						sleep: retry.sleep,
						random: retry.random,
						onRetry: ({ delayMs, hostAsked, status }) => {
							retries++;
							logger.warn({ leg: `${kit.label}-tool`, round, retry: retries, status, delayMs, hostAsked }, `[${kit.label}] round request failed; retrying on the same lane`);
						},
					}
				).then((stream) => {
					// Evaluation is microseconds; the cost of a round is the next request reaching its headers.
					const ms = now() - ranFor.startedAt;
					logger.info(
						{ leg: `${kit.label}-tool`, round, ms, searchMs: ranFor.searchMs, nextRequestMs: now() - nextStarted, calls: ranFor.calls, retries, hedged, ...retry.log, tools: ranFor.tools, errors: ranFor.errors },
						`[${kit.label}] round`
					);
					emit(frame({ calculateToolMs: ms, toolRunMs: ranFor.searchMs }));
					return stream;
				}).catch((error: unknown) => {
					// Logged for a round that fails or stalls. `aborted` is the turn's own cancel or cap.
					logger.warn(
						{
							leg: `${kit.label}-tool`,
							round,
							elapsedMs: now() - nextStarted,
							searchMs: ranFor.searchMs,
							retries,
							hedged,
							status: statusOf(error),
							upstream: upstreamErrorText(error),
							aborted: signal?.aborted === true,
							...retry.log,
						},
						`[${kit.label}] round request failed`
					);
					// Still over the cap with no answer text on screen: the next lane can pick the transcript up, at
					// the absolute round, which is where a resumed lane counts from.
					failure = isRateLimited(error) && before.trim() === "" ? new ToolRoundHandoff(error, chat, round) : error;
					throw error;
				});
		}
		// A round forced to call a tool can still write first: Mistral Large 4 can write a whole answer and
		// then call web_search. Its text is held here, before Pi sees it, and dropped when the round ends in
		// its call; it is released once it passes either bound, so a runaway round still reaches the cap.
		const hold = n === 0 && typeof firstChoice === "object";
		forcedRound = hold;
		const tapped = async (): Promise<AsyncIterable<Output>> => {
			let stream = await source();
			return (async function* () {
				let held: Output[] | null = hold ? [] : null;
				let heldChars = 0;
				const holdStarted = now();
				for (;;) {
					try {
						for await (const chunk of stream) {
							// Leaving the loop closes the request, so nothing more is read once the caller has stopped.
							if (signal?.aborted) throw new Error("the answer was stopped");
							if (chunk.details) lastDetails = chunk.details;
							if (held && !chunk.toolCalls) {
								held.push(chunk);
								if (!chunk.token.special) heldChars += chunk.token.text.length;
								if (heldChars <= FORCED_ROUND_HOLD_CHARS && now() - holdStarted <= FORCED_ROUND_HOLD_MS) continue;
								yield* held;
								held = null;
								continue;
							}
							if (held && chunk.toolCalls) {
								// Never shown, so it stays out of the answer.
								if (heldChars > 0)
									logger.info({ leg: `${kit.label}-tool`, round: 0, chars: heldChars, ms: now() - holdStarted }, "[native] forced round's text held back: the round called its tool");
								held = null;
							}
							yield chunk;
						}
						if (held) yield* held;
						return;
					} catch (error) {
						// A forced round can loop on its own answer instead of calling the tool and end on an error.
						// Nothing of it reached the reader while held, so it is asked once more with the choice left
						// to the model. The turn's own cancel and a 429 keep their paths.
						if (held === null || signal?.aborted || isRateLimited(error)) {
							failure ??= error;
							throw error;
						}
						logger.warn(
							{ leg: `${kit.label}-tool`, round: 0, chars: heldChars, ms: now() - holdStarted, status: statusOf(error), ...retry.log },
							"[native] forced round failed before any text reached the reader; asking again without forcing the tool"
						);
						held = null;
						stream = await attempt(messages, "auto");
					}
				}
			})();
		};
		// `truncated` (finish_reason "length") is read off the final chunk, so it is kept for that chunk
		// rather than passed on alone; it is the last request's that counts.
		truncated = false;
		return chunksToPiStream(
			tapped,
			ORIGIN as never,
			({ truncated: cut, ...side }: Partial<Output> & { truncated?: boolean }) => {
				if (cut) truncated = true;
				if (Object.keys(side).length) emit(frame(side));
			},
			signal
		);
	};

	// The tool run the next request follows, for its round line.
	let lastRound = { startedAt: 0, searchMs: 0, calls: 0, tools: "", errors: 0 };
	// The closing round called a tool anyway: whether the turn ends on what streamed, and the evaluated
	// total it ends on when nothing was written.
	let endHere = false;
	// A card parked the turn: nothing after it runs or is written until the person answers.
	let parked = false;
	let rescued = false;
	let fallback = "";
	let lastCalculations: NonNullable<NativeToolResult["calculation"]>[] = [];
	// What a card that parks the turn saves: every round after the prompt before the one it stopped (that round's
	// call is the one the resumed turn makes), and that round's number, which the resumed turn starts from.
	// It also saves the stopped round's calls, with the result of each that ran before the card, so the resumed
	// turn makes that round again in full rather than the card's call alone.
	const ranResults = new Map<string, string>();
	const pausedAt = (sofar: readonly AgentMessage[], round: AssistantMessage, cardCallId: string): PausedRounds => {
		const rounds = sofar.slice(1);
		const parkedRound = rounds.findLastIndex((m) => (m as { role: string }).role === "assistant");
		const calls = round.content.filter((b): b is ToolCall => b.type === "toolCall");
		return {
			messages: [...messages.slice(promptLength), ...roundsAsChat(parkedRound < 0 ? rounds : rounds.slice(0, parkedRound), hidden)],
			round: startRound + Math.max(0, requests - 1),
			parkedRound: {
				calls: calls.map((c) => {
					const result = ranResults.get(c.id) ?? carriedResults.get(c.id);
					return { name: c.name, arguments: argumentText(c.arguments), ...(result !== undefined ? { result } : {}) };
				}),
				card: calls.findIndex((c) => c.id === cardCallId),
			},
		};
	};
	const confirm = kitBeforeToolCall(kit, (f) => emit(frame(f)), pausedAt);
	let roundStarted = 0;
	let results: NativeToolResult[] = [];
	// Each call's number in the turn, by Pi's call id, so the live log's row for its end replaces the one for
	// its start. Web searches have their own numbered rows (searchProgress) and are left out here.
	const stepOf = new Map<string, number>();
	const pump = async () => {
		const events = agentLoop(
			[{ role: "user", content: "", timestamp: now() } as AgentMessage],
			{
				messages: [],
				tools: kitTools(kit, {
					// A call beside the parked one that was cleared before the card came up (a parallel round clears
					// every call before any runs) does not run: the resumed turn makes it, after the person answers.
					answered: (id) => carriedResults.get(id) ?? (parked ? NOT_RUN_PARKED : undefined),
					ran: (id, content) => ranResults.set(id, content),
				}),
			},
			{
				model: { id: ORIGIN.model, api: ORIGIN.api, provider: ORIGIN.provider } as never,
				convertToLlm: (m) => m as never,
				// Each tool says whether it runs alone (kitTools); a round with any such call runs one call at a time.
				toolExecution: "parallel",
				// Asked to answer without tools and called one anyway: end the turn on what streamed rather than
				// loop, since a further request is latency the reader pays for nothing.
				// Stopped (the reader left, or the turn or answer was stopped): no call starts, including one whose
				// confirmation was answered after the stop.
				beforeToolCall: async (ctx) => {
					if (endHere) return { block: true, terminate: true, reason: "Tool use is finished for this turn." };
					if (parked) return { block: true, terminate: true, reason: "not run: the turn is waiting on a confirmation card." };
					if (signal?.aborted) return STOPPED;
					// Ran before the parked card, and answered from that result: no second card, no second run.
					if (carriedResults.has(ctx.toolCall.id)) return undefined;
					const answer = await confirm?.(ctx);
					if (kit.endsTurn?.(ctx.toolCall.id)) parked = true;
					return signal?.aborted ? STOPPED : answer;
				},
				// Pi ends a round's loop only when every call in it terminates, so a call beside the parked one
				// would carry the turn into another model round, which reads the parked call as refused.
				finishTurn: () => (parked ? { action: "end" } : undefined),
			},
			signal,
			streamFn as never
		);
		let toolsDone: (() => void) | undefined;
		for await (const ev of events) {
			if (ev.type === "message_start" && (ev.message as { role: string }).role === "assistant") {
				const visible = before.replace(THINK, "");
				joinPending = visible !== "" && !/\s$/.test(visible);
				shown = "";
				held = null;
				inThink = false;
				mayHold = !closing && !forcedRound;
			} else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta") {
				const delta = ev.assistantMessageEvent.delta;
				if (held === null) {
					const start = mayHold ? answerTextStart(delta, inThink) : { at: -1, inThink };
					inThink = start.inThink;
					if (start.at < 0) {
						show(delta);
						continue;
					}
					show(delta.slice(0, start.at));
					held = delta.slice(start.at);
					heldSince = now();
				} else held += delta;
				if (held.length > NARRATION_HOLD_CHARS || now() - heldSince > NARRATION_HOLD_MS) releaseHeld();
			} else if (ev.type === "message_end" && (ev.message as { role: string }).role === "assistant") {
				const calls = (ev.message as AssistantMessage).content.filter((c): c is ToolCall => c.type === "toolCall");
				if (!calls.length) {
					releaseHeld();
					continue;
				}
				if (held !== null) {
					// The round ends in its call, so its text was the model saying what it will do next
					// ("the first searches came back empty, so let me try again"): a status, which goes into
					// the reasoning panel above the answer, not into the answer.
					logger.info({ leg: `${kit.label}-tool`, chars: held.length, ...retry.log }, "[native] a tool round's text before its call went to the reasoning panel");
					const narration = held.replace(/<\/?think>/g, "").trim();
					hidden.add(ev.message);
					held = null;
					if (narration) show(`<think>${narration}</think>`);
				}
				if (closing) {
					const written = (before + shown).replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim() !== "";
					if (written || rescued) {
						// End the turn on what streamed rather than loop: a further request is latency the reader
						// pays for nothing. With nothing written, the results code already evaluated are stated.
						logger.warn({ leg: `${kit.label}-tool`, calls: calls.length }, "[calculate] tool called after the round cap; ending the turn on the text so far");
						endHere = true;
						fallback = written ? "" : answerFromCalculations(lastCalculations);
						if (fallback) emit({ token: { id: -1, text: fallback, logprob: 0, special: false }, generated_text: null, details: null });
						// The blocked calls still end in Pi's tool and turn events; with the last round's results
						// cleared they record nothing, where they would record that round's calls a second time.
						results = [];
						continue;
					}
					// Nothing written yet: run the calls once more and ask again for the answer, rather than end empty.
					rescued = true;
					logger.warn({ leg: `${kit.label}-tool`, calls: calls.length }, "[calculate] tool called after the round cap with nothing written; running it once more");
				}
				before += shown;
				shown = "";
				roundStarted = now();
				results = [];
				const streamed = calls.map((c) => ({ id: c.id, name: c.name, arguments: argumentText(c.arguments) }));
				const toolRetrieval = kit.retrievalOf?.(streamed);
				if (toolRetrieval) emit(frame({ toolRetrieval }));
				// What a call shows while it runs (a sandbox waiting for a slot) reaches the live line now.
				if (kit.frames) {
					const frames = kit.frames;
					const done = new Promise<void>((r) => (toolsDone = r));
					void (async () => {
						for (;;) {
							const which = await Promise.race([frames.next().then(() => "frame" as const), done.then(() => "done" as const)]);
							for (const f of frames.take()) emit(frame(f));
							if (which === "done") return;
						}
					})();
				}
			} else if (ev.type === "tool_execution_start") {
				if (ev.toolName !== WEB_SEARCH_TOOL.function.name) {
					const n = stepOf.size + 1;
					stepOf.set(ev.toolCallId, n);
					emit(frame({ toolProgress: { n, tool: ev.toolName } }));
				}
			} else if (ev.type === "tool_execution_end") {
				const n = stepOf.get(ev.toolCallId);
				// A call that never ran (blocked, or declined at its confirmation) has no duration.
				if (n !== undefined) emit(frame({ toolProgress: { n, tool: ev.toolName, ms: Math.round(ev.durationMs ?? 0), ...(ev.isError ? { failed: true } : {}) } }));
				const r = (ev.result as { details?: NativeToolResult }).details;
				if (r) results.push(r);
			} else if (ev.type === "turn_end" && ev.toolResults.length && results.length) {
				toolsDone?.();
				toolsDone = undefined;
				const mcpCalls = results.flatMap((r) => (r.mcpCall ? [r.mcpCall] : []));
				if (mcpCalls.length) emit(frame({ mcpCalls }));
				const calculations = results.flatMap((r) => (r.calculation ? [r.calculation] : []));
				if (calculations.length) {
					lastCalculations = calculations;
					emit(frame({ calculations }));
				}
				const webSearch = results.findLast((r) => r.webSearch)?.webSearch;
				const rag = results.findLast((r) => r.rag)?.rag;
				const searchFailed = webSearch ? undefined : results.find((r) => r.searchFailed)?.searchFailed;
				const searchEmpty = webSearch || searchFailed ? undefined : results.some((r) => r.searchEmpty) || undefined;
				if (webSearch || rag || searchFailed || searchEmpty)
					emit(frame({ toolSources: { ...(webSearch ? { webSearch } : {}), ...(rag ? { rag } : {}), ...(searchFailed ? { searchFailed } : {}), ...(searchEmpty ? { searchEmpty } : {}) } }));
				lastRound = {
					startedAt: roundStarted,
					searchMs: now() - roundStarted,
					calls: ev.toolResults.length,
					tools: ev.toolResults.map((r) => r.toolName).join(","),
					errors: calculations.filter((c) => c.error !== undefined).length,
				};
			}
		}
		const messagesOut = await events.result();
		const last = messagesOut.findLast((m) => (m as { role: string }).role === "assistant") as AssistantMessage | undefined;
		if (last && (last.stopReason === "error" || last.stopReason === "aborted")) {
			queue.push({ error: failure ?? new Error(last.errorMessage ?? "the model request failed") });
			return;
		}
		// A parked turn ends at its card: the answer is written by the turn that resumes it, so nothing is asked again here.
		const recovered = fallback || parked ? "" : await answerLostInReasoning(messagesOut, last);
		await handBackFiles();
		emit({ token: { id: -1, text: "", logprob: 0, special: true }, generated_text: before + shown + fallback + recovered, details: lastDetails, ...(truncated ? { truncated: true } : {}) } as Output);
		queue.push({ end: true });
	};

	// Mistral Large 4 can resume its thinking stream after the block closed and end the round there, so
	// the answer it wrote lands inside reasoning and the reader sees "No answer was produced". Where the
	// reasoning ends and the answer starts can't be told from the text, so the final round is asked once
	// more, with no tools; the lost text stays in the reasoning panel above the new answer.
	const answerLostInReasoning = async (out: AgentMessage[], last: AssistantMessage | undefined): Promise<string> => {
		const text = before + shown;
		if (!last || !text.includes("<think>") || text.replace(OPEN_OR_CLOSED_THINK, "").trim() !== "") return "";
		const unclosed = text.lastIndexOf("<think>") > text.lastIndexOf("</think>");
		const rounds = out.slice(1, out.lastIndexOf(last));
		const started = now();
		let written = unclosed ? "</think>" : "";
		if (unclosed) emit({ token: { id: 0, text: "</think>", logprob: 0, special: false }, generated_text: null, details: null });
		try {
			const stream = await attempt(closingRound([...messages, ...roundsAsChat(rounds, hidden)], "none"), "none", signal);
			// This ask is now the last request, so its length flag is the one the answer carries.
			truncated = false;
			for await (const chunk of stream) {
				if (signal.aborted) throw new Error("the answer was stopped");
				if (chunk.details) lastDetails = chunk.details;
				if ((chunk as { truncated?: boolean }).truncated) truncated = true;
				if (chunk.token.special || !chunk.token.text) continue;
				written += chunk.token.text;
				emit({ token: { id: 0, text: chunk.token.text, logprob: 0, special: false }, generated_text: null, details: null });
			}
		} catch (error) {
			logger.warn({ leg: `${kit.label}-tool`, status: statusOf(error), ...retry.log }, "[native] asking again for an answer lost in reasoning failed");
		}
		// A counter for how often this fires and whether the second ask produced an answer.
		logger.warn(
			{ leg: `${kit.label}-tool`, unclosed, answered: written.replace(OPEN_OR_CLOSED_THINK, "").trim() !== "", ms: now() - started, ...retry.log },
			"[native] final round's answer was lost in reasoning; asked once more without tools"
		);
		return written;
	};
	// The files the turn's calls wrote, saved with the conversation and shown on the answer as files,
	// ahead of the answer's last chunk so the turn's record carries them. A failure here costs the files,
	// never the answer.
	const handBackFiles = async (): Promise<void> => {
		if (!kit.handBack || !input.saveFiles) return;
		const started = now();
		try {
			const files = await kit.handBack();
			if (!files.length) return;
			const refs = await input.saveFiles(
				files.map(({ agentPath, bytes }) => {
					const name = agentPath.split("/").pop() || agentPath;
					return new File([new Uint8Array(bytes)], name, { type: mimeTypes.lookup(name) || "application/octet-stream" });
				})
			);
			// Paths pair with references by position, so a save that answered with another count pairs none.
			if (refs.length !== files.length) {
				logger.warn({ leg: `${kit.label}-tool`, files: files.length, refs: refs.length }, "[sandbox-files] the save returned a different number of files; none shown");
				return;
			}
			// An undefined reference is a file the upload screen refused: it is left off the answer.
			refs.forEach((ref, i) =>
				ref && emit(
					frame({
						agentFile: {
							name: ref.name,
							sha: ref.value,
							mime: ref.mime,
							agentPath: files[i].agentPath,
							...(ref.agentTurn ? { agentTurn: ref.agentTurn } : {}),
						},
					})
				)
			);
			logger.info({ leg: `${kit.label}-tool`, files: refs.filter(Boolean).length, ms: now() - started }, "[sandbox-files] files handed back with the answer");
		} catch (error) {
			logger.warn(
				{ leg: `${kit.label}-tool`, err: error instanceof Error ? error.name : String(error), ms: now() - started },
				"[sandbox-files] handing the turn's files back failed; the answer goes out without them"
			);
		}
	};
	void pump().catch((error: unknown) => queue.push({ error }));

	let settled = false;
	const out = (async function* () {
		try {
			for await (const item of queue.drain()) {
				if ("out" in item) yield item.out;
				else if ("end" in item) {
					settled = true;
					return;
				} else {
					settled = true;
					throw item.error;
				}
			}
		} finally {
			// Left before the loop ended: stop it. A loop that ended on its own leaves its requests be.
			if (!settled) stop.abort();
		}
	})();
	// A generator's return() waits behind a next() already in flight, which here waits on Pi's next event,
	// perhaps a tool call. So the stop happens when return() is called, and the end item lets that next() settle.
	const finish = out.return.bind(out);
	out.return = (value) => {
		if (!settled) stop.abort();
		queue.push({ end: true });
		return finish(value);
	};
	return out;
}
