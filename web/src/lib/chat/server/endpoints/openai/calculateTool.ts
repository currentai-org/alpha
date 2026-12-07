// The answer model is offered one OpenAI-style function,
// `calculate({expression})`, with tool_choice "auto". When it calls it, code evaluates the expression
// with evaluateArithmetic (mathjs behind an arithmetic-only tree check), the result goes back as a `tool` message, and the same answer continues in a
// second request, so the visitor reads one answer. Each expression and its result also go to the UI,
// so the visitor can check the setup the model wrote down, not just the number that came out of it.
//
// Why a model-native tool and not a side call: a model offered the tool misses arithmetic mainly on
// turns where it skips the tool, so the persona tells it to call `calculate` before stating any number
// (CALCULATE_FIRST_CLAUSE in persona.ts). A hybrid setup that stamps "arithmetic checked by code" on a
// total can be right about the arithmetic and wrong about the setup, so the UI shows the expression
// and never says "checked" or "verified".
//
// Model-agnostic: nothing here names a model. The model's own `supportsTools` decides whether it is
// offered to that model.

import { catalogByGatewayId } from "$lib/chat/routing/catalog";
import type OpenAI from "openai";
import { logger } from "$lib/chat/server/logger";
import { evaluateArithmetic, evaluateExactInteger } from "$lib/chat/server/textGeneration/evaluateArithmetic";
import { rolesNeedFlattening } from "../../modelProfiles";
import {
	createHedgeThrottle,
	type HedgeThrottle,
	type RetryPolicy,
} from "../retryPolicy";
import type {
	NativeToolKit,
	StreamedToolCall,
	TextGenerationStreamOutputSimplified,
} from "../types";

const warnedWithoutTools = new Set<string>();
const warnedNativeFirst = new Set<string>();

/**
 * Whether the answer request for this model goes out on the native-first path (endpointOai.ts),
 * which hedges with a flattened resend and has no place for a tool round. A model with no measured
 * profile row counts as needing the flatten, so a new tool-capable model lands here until its row exists.
 * A model on this path whose tool the endpoint dropped, while the persona still tells it to call
 * `calculate`, writes "Calling `calculate`" as prose.
 */
export function answersNativeFirst(modelId: string): boolean {
	return rolesNeedFlattening(modelId);
}

/**
 * Whether this turn offers `calculate`. Needs the model's config declaring tool support, because a
 * model that does not do tool calls either ignores the tool or answers with a malformed one. A model
 * that declares no tool support is logged once per model rather than silently skipped.
 */
export function calculateToolOffered(model: { id?: string; name?: string; supportsTools?: boolean }): boolean {
	const id = model.id ?? model.name ?? "unknown";
	if (model.supportsTools) {
		if (!answersNativeFirst(id)) return true;
		if (!warnedNativeFirst.has(id)) {
			warnedNativeFirst.add(id);
			logger.warn(
				{ leg: "calculate-tool", model: id },
				"[calculate] this model's answer goes out native-first, which cannot run the tool loop; the tool and the persona's calculate paragraph are both withheld"
			);
		}
		return false;
	}
	if (!warnedWithoutTools.has(id)) {
		warnedWithoutTools.add(id);
		logger.warn(
			{ leg: "calculate-tool", model: id },
			"[calculate] this model's config does not set supportsTools; the tool is not offered"
		);
	}
	return false;
}

export const CALCULATE_TOOL_NAME = "calculate";

// Same name, description and parameter as the evaluation harness's tool, except the clock-time
// sentence in the parameter's description.
const CALCULATE_TOOL: OpenAI.Chat.Completions.ChatCompletionTool = {
	type: "function",
	function: {
		name: CALCULATE_TOOL_NAME,
		description: "Evaluate an arithmetic expression exactly and return the result.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["expression"],
			properties: {
				expression: {
					type: "string",
					// Without the clock-time form named here, a model sends minutes since midnight for an
					// arrival time, and the note's "= 1480" matches nothing in the answer. The functions are
					// named with a cap's form so a capped benefit takes one call instead of a round per step.
					description:
						"The arithmetic expression, using numbers, + - * / ^, parentheses and the functions min, max, round, floor, ceil, abs, sqrt and pow. Apply a cap as min(amount, cap) and a floor as max(amount, floor), as in min(1840 * 0.65, 1150) + 2 * 42. To add or subtract clock times or durations, write them as H:MM terms, as in 23:35 + 1:05, and the result comes back as a time.",
				},
			},
		},
	},
};

// On the native turn, "12 people, 3 at 0.5 FTE, two full-timers drop to 0.5" is easy to write as
// (9 * 1) + (3 * 0.5) + (2 * 0.5), which leaves the two movers in the full-time count. On native
// turns the tool requires each group's size after every change before the expression, for a model
// whose harness row asks for it (`calculateCounts`). Whether it helps depends on the model and on
// whether past calls are replayed in the request (harnessProfiles.ts). The evaluator reads
// `expression` alone.
const CALCULATE_COUNTS_TOOL: OpenAI.Chat.Completions.ChatCompletionTool = {
	type: "function",
	function: {
		...CALCULATE_TOOL.function,
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["counts", "expression"],
			properties: {
				counts: {
					type: "string",
					description:
						"Before the expression: each group the numbers come from and how many are in it once every change in the message has happened, one per line, as label: number. Something that moves from one group to another counts in the new group only.",
				},
				...(CALCULATE_TOOL.function.parameters as { properties: Record<string, unknown> }).properties,
			},
		},
	},
};

/** The calculate definition a native turn offers a model whose row sets `calculateCounts`. */
export const CALCULATE_COUNTS_DEFINITIONS: NativeToolKit["definitions"] = [
	CALCULATE_COUNTS_TOOL as NativeToolKit["definitions"][number],
];

/** One evaluated call, as the UI shows it. Exactly one of `result` and `error` is set. `counts` is the
 *  group list a model offered CALCULATE_COUNTS_TOOL wrote, kept so withPastCalculations can replay it. */
type Calculation = { expression: string; result?: string; error?: string; counts?: string };

/** A group list is a few short lines; past this it is the model writing prose into the field. */
const MAX_COUNTS_CHARS = 500;

/** Readable, exact enough, and the same string the model and the visitor both see. Twelve significant
 *  digits drops float noise (0.1 + 0.2) without losing anything a person would type. An exact integer
 *  carries no float noise, so it is returned whole: rounding 2^43 to twelve digits would give
 *  8796093022210. Past 2^53 a float is no longer exact, so an integer-only expression is worked in
 *  BigInt; as a float, 987654321 * 123456789 comes out as 121932631113000000. A value at or past 10^12
 *  that still has no exact form says it is rounded, so it never reads as an exact whole number. */
function formatResult(value: number, expression: string): string {
	// First, since a safe result can still come from an inexact step: 2^53 + 1 - 2^53 is 0 as floats.
	const exact = evaluateExactInteger(expression);
	if (exact !== null) return exact.toString();
	if (Number.isSafeInteger(value)) return String(value);
	if (Math.abs(value) >= 1e12) return `about ${value.toPrecision(12)} (rounded to 12 significant digits)`;
	return String(Number(value.toPrecision(12)));
}

/**
 * Evaluates one call. Never throws: anything wrong comes back as `error`, which the model reads as the
 * tool's answer and can correct. A malformed call must not end the turn.
 */
export function runCalculate(call: StreamedToolCall): Calculation {
	let expression = "";
	let counts = "";
	try {
		const args = JSON.parse(call.arguments || "{}") as { expression?: unknown; counts?: unknown };
		if (typeof args?.expression === "string") expression = args.expression.trim();
		if (typeof args?.counts === "string") counts = args.counts.trim().slice(0, MAX_COUNTS_CHARS);
	} catch {
		return { expression: call.arguments.slice(0, 200), error: "the arguments were not valid JSON" };
	}
	if (call.name !== CALCULATE_TOOL_NAME) {
		return { expression, error: `there is no tool named "${call.name}"; the only tool is calculate` };
	}
	if (!expression) return { expression, error: "no expression was given" };
	const withCounts = counts ? { counts } : {};
	const clock = addClockTimes(expression);
	if (clock !== null) return { expression, result: clock, ...withCounts };
	const days = daysBetween(expression);
	if (days !== null) return { expression, result: days, ...withCounts };
	const date = expression.match(DATE_TERM)?.[0];
	if (date) return { expression, error: dateError(date), ...withCounts };
	const value = evaluateArithmetic(expression);
	if (value === null) {
		return {
			expression,
			error:
				"could not evaluate this; use only numbers, + - * / ^, parentheses and min, max, round, floor, ceil, abs, sqrt or pow, with no units, words, variables or division by zero. For clock times, add or subtract H:MM terms, as in 23:35 + 1:05",
		};
	}
	return { expression, result: formatResult(value, expression), ...withCounts };
}

/**
 * A calendar date written as digits: 2026-10-28, 2026/10/28, 28/10/2026, 10-28-2026, 28.10.2026. mathjs reads
 * each one as arithmetic, so `2026-10-28 - 2026-10-26` comes back as -74 and `(2026-10-28) - (2026-10-26)` as -2.
 * Such a call is refused with a message saying what to do instead. Spaced subtraction (`2026 - 10 - 28`) is left to the evaluator.
 */
const DATE_TERM = /(?<![\d.])(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})(?![\d.])/;

/**
 * One year-first date minus another, `2026-12-21 - 2026-11-14`, each optionally in parentheses, counted
 * exactly as whole days. A model asked how many days are left sends this shape, and refusing it would
 * leave the person with a "could not be worked out" note under an answer the model counted by hand. Only
 * year-first dates qualify: 10/11/2026 is October or November depending on who wrote it, so day-first and
 * month-first dates, and any other arithmetic on a date, are still refused below.
 */
const DATE_DIFFERENCE =
	/^\(?\s*(\d{4})([-/.])(\d{1,2})\2(\d{1,2})\s*\)?\s*-\s*\(?\s*(\d{4})([-/.])(\d{1,2})\6(\d{1,2})\s*\)?$/;

function utcDay(y: string, m: string, d: string): number | null {
	const [year, month, day] = [Number(y), Number(m), Number(d)];
	const t = Date.UTC(year, month - 1, day);
	const back = new Date(t);
	// 2026-02-30 rolls over to March in Date.UTC; a date that does not exist is refused, not counted.
	if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
	return t / 86_400_000;
}

function daysBetween(expression: string): string | null {
	const m = expression.match(DATE_DIFFERENCE);
	if (!m) return null;
	const later = utcDay(m[1], m[3], m[4]);
	const earlier = utcDay(m[5], m[7], m[8]);
	if (later === null || earlier === null) return null;
	const n = later - earlier;
	return `${n} ${Math.abs(n) === 1 ? "day" : "days"}`;
}

function dateError(date: string): string {
	return `"${date}" is a date, and calculate reads it as arithmetic (${date.replace(/[-/.]/g, (c) => ` ${c} `)}), not as a day, so any result would be wrong. To count the days between two dates, send one year-first date minus the other, as in 2026-12-21 - 2026-11-14, and calculate counts the days exactly; send no other arithmetic on a date. Otherwise use a code-running tool if this turn has one, or work it out in whole numbers: within one month subtract the days of the month (28 Oct minus 26 Oct is 28 - 26); across months add the days left in the first month to the day in the last, plus the length of any month between.`;
}

const CLOCK_TERM = /^\d{1,2}:[0-5]\d$/;
const MINUTES_PER_DAY = 24 * 60;

const hm = (minutes: number, pad: boolean): string =>
	`${String(Math.floor(minutes / 60)).padStart(pad ? 2 : 1, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/**
 * H:MM terms joined by + and -, as a model writes an arrival time ("23:35 + 1:05").
 * evaluateArithmetic refuses that form, and the retry comes back in minutes since midnight (1480),
 * which no reader can match to "12:40 AM". The result is the total as H:MM, and when it leaves
 * the day, the time of day it lands on, so a sum of durations and a clock time plus a duration both read
 * right. Anything else, a bare number among the terms included, is left to evaluateArithmetic.
 */
function addClockTimes(expression: string): string | null {
	const parts = expression.replace(/\s+/g, "").split(/([+-])/);
	if (parts.length < 3) return null;
	let total = 0;
	for (let i = 0; i < parts.length; i += 2) {
		const term = parts[i];
		if (!CLOCK_TERM.test(term)) return null;
		const [h, m] = term.split(":").map(Number);
		total += (i > 0 && parts[i - 1] === "-" ? -1 : 1) * (h * 60 + m);
	}
	const sign = total < 0 ? "-" : "";
	const sum = `${sign}${hm(Math.abs(total), false)}`;
	if (total >= 0 && total < MINUTES_PER_DAY) return sum;
	const days = Math.floor(total / MINUTES_PER_DAY);
	const timeOfDay = hm(total - days * MINUTES_PER_DAY, true);
	const when =
		days === 1 ? "the next day" : days === -1 ? "the day before" : days > 0 ? `${days} days later` : `${-days} days before`;
	return `${sum}, which is ${timeOfDay} ${when}`;
}

/** The answer a turn ends on when the model never wrote one: each evaluated expression and its result,
 *  or nothing when no call evaluated, which leaves the turn's own "couldn't answer". */
export function answerFromCalculations(calculations: readonly Calculation[]): string {
	const answered = calculations.filter((c) => c.result !== undefined);
	return answered.map((c) => `${c.expression} = ${c.result}`).join("\n\n");
}

/** What the model reads back for one call. */
function toolMessageContent(c: Calculation): string {
	return c.error !== undefined ? `error: ${c.error}` : (c.result as string);
}

type Output = TextGenerationStreamOutputSimplified;
type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/**
 * A later round stayed over the host's rate cap through its same-lane retries before the answer had
 * written a word. Nothing the reader saw would be spliced, so withFailover may hand the
 * transcript, tool results included, to the next lane, which continues the loop instead of rerunning
 * the tools. `cause` is the 429 itself, rethrown where there is no next lane.
 */
export class ToolRoundHandoff extends Error {
	constructor(
		readonly cause: unknown,
		readonly messages: ChatMessage[],
		readonly round: number
	) {
		super("tool round rate-limited before any answer text; handing the transcript to the next lane");
	}

	/** The 429's own status, so a lane with no next lane to catch this (a single-lane model reaches the
	 *  route unwrapped) still ends on the busy copy every other over-cap turn gets. */
	get status(): unknown {
		return (this.cause as { status?: unknown } | null)?.status;
	}
}

/**
 * Earlier answers' calculate calls, back in the history as the calls and results they were.
 * Without them a follow-up sees only the prose total and rebuilds the groups: on "one more full-time
 * student joins", the 7 full-time equivalents can be counted as 7 full-timers. `messages` and `mapped` line up one to one, as prepareMessagesWithFiles
 * returns them. Only failed calls are left out, since their error taught the earlier turn nothing the
 * next one needs. A call's `counts` goes back with it: when the first turn wrote "8 + (2 * 0.5)",
 * the expression alone does not say which student switched groups, and the group list does.
 */
export function withPastCalculations(
	messages: readonly { from: string; calculations?: Calculation[] }[],
	mapped: ChatMessage[]
): ChatMessage[] {
	return mapped.flatMap((m, i): ChatMessage[] => {
		const source = messages[i];
		const calcs =
			source?.from === "assistant"
				? (source.calculations ?? []).filter((c) => c.result !== undefined)
				: [];
		if (!calcs.length) return [m];
		// Mistral takes only 9-character [a-zA-Z0-9] ids.
		const ids = calcs.map((_, j) => `p${String(i % 1e5).padStart(5, "0")}${String(j % 1e3).padStart(3, "0")}`);
		return [
			{
				role: "assistant",
				content: null,
				tool_calls: calcs.map((c, j) => ({
					id: ids[j],
					type: "function" as const,
					function: {
						name: CALCULATE_TOOL_NAME,
						arguments: JSON.stringify(c.counts ? { counts: c.counts, expression: c.expression } : { expression: c.expression }),
					},
				})),
			},
			...calcs.map((c, j) => ({ role: "tool" as const, tool_call_id: ids[j], content: c.result as string })),
			m,
		];
	});
}

/** "auto", "none" and "required" as the API spells them, or one named tool the round must call. */
export type ToolChoice = "auto" | "none" | "required" | { type: "function"; function: { name: string } };

/** The choice sent for `gatewayId`: a named tool becomes "required" for a model that ignores one. */
export function wireToolChoice(choice: ToolChoice, gatewayId: string | undefined): ToolChoice {
	return typeof choice === "object" && catalogByGatewayId(gatewayId)?.namedToolChoice === false ? "required" : choice;
}

/** The scaffolded harness's one tool: calculate, evaluated by code. */
export const CALCULATE_KIT: NativeToolKit = {
	label: "calculate",
	definitions: [CALCULATE_TOOL as NativeToolKit["definitions"][number]],
	run: async (call) => {
		const calculation = runCalculate(call);
		return { content: toolMessageContent(calculation), calculation };
	},
};

// A round forced to call a tool can still write first: Mistral Large 4 can write a whole answer and
// then call web_search, so the reader would get that answer and then the searched one. The forced
// round's text is held, and dropped when the round ends in its call. It is released to stream once
// it passes either bound, so a runaway round still reaches the loop-cut. The time bound stays well
// under the page's 8 s silence watchdog (+page.svelte FIRST_TOKEN_TIMEOUT_MS), which nothing re-arms
// during the hold.
export const FORCED_ROUND_HOLD_MS = 4_000;
export const FORCED_ROUND_HOLD_CHARS = 1_500;

export type ToolRoundRetry = {
	deadlineAt?: number;
	/** When the loop stops offering tools: the next round is the closing one. Omitted: no
	 *  time limit, only `maxRounds`. */
	answerBy?: number;
	/** Read when the loop closes: what the closing round tells the model to say first, if anything. */
	closingNote?: string;
	/** Read before each round after the first that may still call a tool: a line the round's request ends
	 *  on, telling the model what it has spent so far (a long task's meter). Undefined adds nothing. */
	roundNote?: (round: number, maxRounds: number) => string | undefined;
	signal?: AbortSignal;
	policy?: RetryPolicy;
	/** How long a later round's request may go without response headers before a second one goes out
	 *  alongside it, on the same lane. Null or omitted: no hedge, the one request waits for the turn's cap. */
	hedgeAfterMs?: number | null;
	/** Defaults to the module-wide bucket. Tests pass their own so one case cannot drain another's. */
	throttle?: HedgeThrottle;
	/** What the round lines name besides the round: the model and the host the request went to. */
	log?: { model?: string; lane?: string };
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	random?: () => number;
};

// `tool_choice: "none"` alone does not end the searching: given three rounds of results that
// do not answer the question, a model can keep searching in its text, writing `⟦web_search⟧{query=…}`
// until max_tokens. A closing message last in the request makes it answer from the results and say what
// they did not cover. It goes as a user turn because some chat templates refuse a system message
// anywhere but first, and it is added to the request only, never to the history a later round builds on.
const CLOSING_ROUND_MESSAGE =
	"Tool use is finished for this turn. Answer the question now from the tool results above, in prose, in the language the question was asked in. Do not call or mention a tool. If the results do not cover something, say so.";

/** The messages to send for a round: a round that may not call a tool ends on the closing message, led
 *  by `note` when the loop was closed for a reason the person should hear (a spent long-task budget). */
export function closingRound(messages: ChatMessage[], choice: ToolChoice, note?: string): ChatMessage[] {
	if (choice !== "none") return messages;
	return [...messages, { role: "user", content: note ? `${note} ${CLOSING_ROUND_MESSAGE}` : CLOSING_ROUND_MESSAGE }];
}

/** A round that may still call a tool, with `note` added to the end of the tool result it follows. The
 *  note rides on that result rather than a message of its own, so the person's request stays the last user
 *  turn the model (or a mock matching on it) reads. It is sent with this round's request only and never
 *  joins the transcript, so each round carries the newest meter. A round that does not follow a tool
 *  result (the first) carries no note. */
export function meteredRound(messages: ChatMessage[], note: string | undefined): ChatMessage[] {
	const last = messages[messages.length - 1];
	if (!note || last?.role !== "tool") return messages;
	const content = typeof last.content === "string" ? `${last.content}\n\n${note}` : [...last.content, { type: "text" as const, text: note }];
	return [...messages.slice(0, -1), { ...last, content }];
}

/** A later round that has not reached response headers after 12 s gets a second request. A round
 *  that never reaches them would end the turn on the 45 s cap; a second request sent at 12 s still
 *  has time to answer inside it. */
export const TOOL_ROUND_HEDGE_AFTER_MS = 12_000;

/** How long a tool loop may keep calling tools before the next round must answer. The ceiling a
 *  still-working turn can stretch to is ~155 s; this leaves an answer round room inside it. */
export const TOOL_LOOP_ANSWER_BY_MS = 90_000;

// Per-instance, as failover.ts keeps its own: a broad outage stops tool-round hedges without touching round one's.
export const roundHedgeThrottle = createHedgeThrottle();

/**
 * Sends one round's request; with `hedgeAfterMs` set and no headers by then, sends a second alongside
 * it on the same lane, keeps whichever reaches headers first and cuts the other (failover.ts
 * attemptLane does the same for round one). A rejection while the other is still in flight
 * is waited out; when both fail, the last error goes to withRetry, which decides as before.
 */
export async function sendRound<T extends AsyncGenerator<Output, void, void>>(
	send: (signal?: AbortSignal) => Promise<T>,
	opts: { hedgeAfterMs: number | null; turnSignal?: AbortSignal; throttle: HedgeThrottle; onHedge: () => void }
): Promise<T> {
	if (opts.hedgeAfterMs === null) return send();
	type Settled = { id: number; ok: true; value: T } | { id: number; ok: false; error: unknown };
	const controllers = new Map<number, AbortController>();
	const live = new Map<number, Promise<Settled>>();
	let started = 0;
	let lastError: unknown;
	const start = () => {
		const id = started++;
		const controller = new AbortController();
		// A listener attached after the abort never fires, so an already-cancelled turn cuts the attempt here.
		if (opts.turnSignal?.aborted) controller.abort();
		else opts.turnSignal?.addEventListener("abort", () => controller.abort(), { once: true });
		controllers.set(id, controller);
		live.set(
			id,
			send(controller.signal).then(
				(value): Settled => ({ id, ok: true, value }),
				(error): Settled => ({ id, ok: false, error })
			)
		);
	};
	start();
	while (live.size > 0) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tick =
			started < 2 && opts.throttle.allows()
				? new Promise<"hedge">((resolve) => {
						timer = setTimeout(() => resolve("hedge"), opts.hedgeAfterMs ?? 0);
					})
				: null;
		let raced: Settled | "hedge";
		try {
			raced = await Promise.race<Settled | "hedge">([...live.values(), ...(tick ? [tick] : [])]);
		} finally {
			clearTimeout(timer);
		}
		if (raced === "hedge") {
			opts.onHedge();
			start();
			continue;
		}
		live.delete(raced.id);
		if (raced.ok) {
			opts.throttle.record(true);
			for (const [id, controller] of controllers) if (id !== raced.id) controller.abort();
			// A loser that reaches its headers after the cut is closed, never read.
			for (const pending of live.values())
				void pending.then((loser) => {
					if (loser.ok) void loser.value.return(undefined).catch(() => {});
				});
			return raced.value;
		}
		opts.throttle.record(false);
		lastError = raced.error;
	}
	throw lastError;
}
