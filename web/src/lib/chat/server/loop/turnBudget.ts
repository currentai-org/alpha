// What one chat turn may spend: tool rounds, MCP tool calls and wall time, for each kind of turn.
// Every cap a turn's tool loop reads comes from here, so a change to one turn type's budget is one edit
// that shows the other types beside it.
//
// Wall time is set by the deadline ladder (deadlineLadder.ts), whose rungs are bound by the platform's
// invocation limit and the stale-generation window; the budget names the rungs each turn type runs on
// rather than copying them. `wallMs` is when the route's total cap first fires. A turn still busy then
// (streaming, running a tool, or waiting on the model's next round after a call) is extended once, up
// to `ceilingMs`, or to `searchedCeilingMs` once it has searched the web.
import {
	BACKGROUND_TASK_GENERATION_TIMEOUT_MS,
	DEFAULT_GENERATION_TIMEOUT_MS,
	MAX_SAFE_GENERATION_TIMEOUT_MS,
	MAX_SEARCHED_GENERATION_TIMEOUT_MS,
} from "$lib/chat/utils/deadlineLadder";
import { CONFIRM_WINDOW_MS } from "$lib/chat/server/mcp/confirm";

export interface TurnBudget {
	/** Tool rounds before the model must answer without tools. */
	rounds: number;
	/** MCP tool calls across every server this turn, the sandbox's included. */
	calls: number;
	/** When the route's total cap first fires (the default; GENERATION_TIMEOUT_MS overrides it). */
	wallMs: number;
	/** The most an extension reaches for a turn that has not searched. */
	ceilingMs: number;
	/** The most an extension reaches once the turn has searched. */
	searchedCeilingMs: number;
	/** How long a confirmation card waits for the person before the call is refused. The route holds the
	 *  turn's clock while it waits, except on a long task, whose card parks the task instead. */
	confirmWindowMs: number;
	/** The `reasoning_effort` a turn of this type asks for when the person chose none and left reasoning
	 *  on. Unset sends none, which leaves the model at its own default: what every turn did before this
	 *  field. A lower value trades answer quality for a shorter first round, so it is set only from a
	 *  measured A/B on the turn type. */
	reasoningEffort?: TurnEffort;
}

export type TurnEffort = "none" | "low" | "medium" | "high";

export type TurnType = "ordinary" | "sandbox" | "longTask";

export const TURN_BUDGETS = {
	/** A browser's turn without the sandbox: calculate, web search, connected MCP servers. */
	ordinary: {
		// Native tool turns on production over 14 days to 2026-12-05 (2,566 turns, `[native] round request
		// sent`): 65% used one tool round, 32% two, 2% three. Three rounds cover a two-step lookup and its
		// check; a fourth is latency nearly nobody needs.
		rounds: 3,
		// A read-then-write task needs two calls; four leaves room for one retry of each. The cap bounds what a
		// looping model, or a tool result trying to steer it, can do in one turn.
		calls: 4,
		// Production `[turn] outcome` over 14 days: genElapsedMs p99 20.1 s, max 22.2 s (deadlineLadder.ts).
		wallMs: DEFAULT_GENERATION_TIMEOUT_MS,
		ceilingMs: MAX_SAFE_GENERATION_TIMEOUT_MS,
		// Searched turns on hosted alpha, twenty per path: wall p50 21.5 s, p90 39.5 s, 2026-12-03.
		searchedCeilingMs: MAX_SEARCHED_GENERATION_TIMEOUT_MS,
		// The person is watching; 90 s fits inside the room an ordinary turn has under its ceiling (confirm.ts).
		confirmWindowMs: CONFIRM_WINDOW_MS,
		// Medium keeps a searched turn shorter on a model that reasons at length by default without losing
		// the facts low drops (web/evals/reasoning-effort). As on a sandbox turn, only a model whose
		// verified profile lists efforts sends it.
		reasoningEffort: "medium",
	},
	/** A browser's turn with the conversation's sandbox offered. */
	sandbox: {
		// A write, run and check task needs four rounds or more. Six leaves one round to read a failure and
		// fix it; a task that needs more goes to the worker as a long task.
		rounds: 6,
		// Large 3 through chat makes one call per file, so a multi-step task needs about twelve calls. Sandbox
		// turns on production over 14 days to 2026-12-05 made one or two (44 turns). Six rounds stay the bound.
		calls: 16,
		// Code turns on hosted alpha, twenty per path: wall p50 8.4 s, p90 9.8 s, 2026-12-03. Answer rounds after a
		// sandbox call on a preview took 3.7-18.7 s (ten turns, 2026-12-04), which the ceiling leaves room for.
		wallMs: DEFAULT_GENERATION_TIMEOUT_MS,
		ceilingMs: MAX_SAFE_GENERATION_TIMEOUT_MS,
		searchedCeilingMs: MAX_SEARCHED_GENERATION_TIMEOUT_MS,
		confirmWindowMs: CONFIRM_WINDOW_MS,
		// Mistral Large 4 (`mistral-large-2610`) on alpha develop, twenty code and twenty write turns per arm,
		// interleaved, 2026-12-05: unset passed 39/40 and low 40/40; time to the first tool call or visible
		// token p50 3.6 s to 3.3 s (code) and 3.8 s to 3.4 s (write), wall p50 12.7 s to 11.1 s and 14.4 s to
		// 11.2 s, output tokens about halved. Only a model whose verified profile lists efforts sends it
		// (`acceptsReasoningEffort`); the picker's default, Mistral Medium 3.5, has none and sends nothing.
		reasoningEffort: "low",
	},
	/** A long task's turn, which the worker runs with nobody watching (locals.backgroundTask). */
	longTask: {
		// Room to write, run, read the failure and fix it several times over, at up to 120 s a command.
		rounds: 30,
		calls: 80,
		// Fits thirty sandbox rounds at their 90 s call cap with room for the model's own rounds.
		wallMs: BACKGROUND_TASK_GENERATION_TIMEOUT_MS,
		ceilingMs: BACKGROUND_TASK_GENERATION_TIMEOUT_MS,
		searchedCeilingMs: BACKGROUND_TASK_GENERATION_TIMEOUT_MS,
		// Nobody may be watching: the person queued the task and may have closed the tab. The card parks the
		// task instead of holding its turn (mcp/serversKit.ts `park`), so the wait costs no worker slot and can
		// be an afternoon. Under the elicitation row's 24 h cleanup (db/cleanup.ts), so the row is still there
		// when the deadline closes it.
		confirmWindowMs: 6 * 60 * 60_000,
	},
} as const satisfies Record<TurnType, TurnBudget>;

/**
 * The effort this turn sends. The person's own choice wins, and so does "reasoning off": the route
 * allows a default only when the model reasons, the person left reasoning on and chose no effort
 * (`defaultAllowed`). Otherwise the turn type's budget says, and unset sends none.
 */
export function turnReasoningEffort(opts: {
	chosen: TurnEffort | undefined;
	defaultAllowed: boolean | undefined;
	turnType: TurnType;
	budgets?: Readonly<Record<TurnType, Pick<TurnBudget, "reasoningEffort">>>;
}): TurnEffort | undefined {
	if (opts.chosen) return opts.chosen;
	if (!opts.defaultAllowed) return undefined;
	if (opts.budgets) return opts.budgets[opts.turnType].reasoningEffort;
	// Read through the TurnBudget shape: the `as const` rows leave out a key only some of them set.
	const row: TurnBudget = TURN_BUDGETS[opts.turnType];
	return row.reasoningEffort;
}
