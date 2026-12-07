/**
 * The daily token budget on long tasks, per account (LONG_TASK_TOKENS_PER_DAY in web/config/usageLimits.ts says what it trades).
 *
 * Each model round of a long task's turn inserts one `message_events` row carrying the tokens it spent
 * (prompt plus completion, from the provider's usage), and the budget is their sum over a sliding 24
 * hours, as the attachment allowance sums bytes. It is checked twice:
 *
 * - before a task is queued (mcp/backgroundTaskKit.ts): with the day's budget spent, no confirmation
 *   card opens and the model tells the person when it resets;
 * - also before a task is queued: an account with LONG_TASKS_UNFINISHED_PER_ACCOUNT tasks queued or
 *   running (across its conversations) is refused the same way, and told to ask again once one finishes;
 * - while a task runs (endpoints/openai/endpointOai.ts): once its account crosses the budget, the next
 *   round is the closing one, so the task answers from what it has and says the budget is used up.
 *
 * Long tasks run for signed-in accounts only (the sandbox is offered to no guest), so the key is always
 * the account id. A team account (teamAccount.ts) gets STAFF_TIER.longTaskTokensPerDay.
 *
 * FAILS OPEN on a database error, like the other `message_events` limits: the turn and task limits
 * (CHAT_TURNS_PER_DAY, the 15-minute timeout, 30 rounds) still bound a task the count could not see.
 */
import { collections } from "$lib/chat/server/database";
import { logger } from "$lib/chat/server/logger.js";
import { retryAfterWords } from "$lib/chat/server/retryAfterWords";
import { isTeamAccount } from "$lib/chat/server/teamAccount";
import { LONG_TASK_TOKENS_PER_DAY, LONG_TASKS_UNFINISHED_PER_ACCOUNT, STAFF_TIER } from "../../../../../config/usageLimits";
import { unfinishedBackgroundTasksFor } from "./backgroundTasks";
import { TURN_BUDGETS } from "$lib/chat/server/loop/turnBudget";
import { longTaskUsdCeiling, roundUsd, type ModelPrice } from "$lib/chat/server/modelPrice";

const TYPE = "longTaskTokens";
const LABEL = "long-task-tokens";
export const LONG_TASK_TOKEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** This account's daily long-task tokens: the staff tier's for a team account, everyone else's otherwise. */
export function longTaskTokensPerDay(user: App.Locals["user"] | undefined): number {
	return isTeamAccount(user) ? STAFF_TIER.longTaskTokensPerDay : LONG_TASK_TOKENS_PER_DAY;
}

/** What the account has spent in the last 24 hours, and when its oldest counted round stops counting. */
export type LongTaskTokensSpent = { used: number; oldestExpiresAt?: Date };

/** The account's long-task tokens in the last 24 hours, or null when the read failed. */
export async function longTaskTokensSpent(userId: string, now = Date.now()): Promise<LongTaskTokensSpent | null> {
	try {
		const rows = await collections.messageEvents
			.find({ type: TYPE, userId, expiresAt: { $gt: new Date(now) } })
			.toArray();
		let used = 0;
		let oldest: Date | undefined;
		for (const r of rows) {
			used += r.tokens ?? 0;
			const at = new Date(r.expiresAt);
			if (!oldest || at < oldest) oldest = at;
		}
		return { used, ...(oldest ? { oldestExpiresAt: oldest } : {}) };
	} catch (e) {
		logger.warn(e, `[${LABEL}] count failed — the long task is allowed`);
		return null;
	}
}

/** Count one round's tokens against the account. Never throws. */
export async function recordLongTaskTokens(userId: string, tokens: number, now = Date.now()): Promise<void> {
	if (!(tokens > 0)) return;
	try {
		await collections.messageEvents.insertOne({
			type: TYPE,
			userId,
			tokens: Math.round(tokens),
			createdAt: new Date(now),
			expiresAt: new Date(now + LONG_TASK_TOKEN_WINDOW_MS),
		});
	} catch (e) {
		logger.warn(e, `[${LABEL}] failed to record — continuing`);
	}
}

/** Seconds until some of the budget comes back: when the oldest counted round stops counting. */
function secondsUntilReset(spent: LongTaskTokensSpent | null, now: number): number | null {
	if (!spent?.oldestExpiresAt) return null;
	return Math.max(1, Math.ceil((spent.oldestExpiresAt.getTime() - now) / 1000));
}

/** What a person is told when today's long-task budget is used up. */
export function longTaskBudgetUsedText(retryAfterSecs: number | null): string {
	const base = "Today's budget for long tasks on this account is used up.";
	if (retryAfterSecs === null) return `${base} It comes back within 24 hours.`;
	return `${base} It starts coming back ${retryAfterWords(retryAfterSecs)}.`;
}

/** What a person is told when one task reached LONG_TASK_USD_PER_TASK. */
export function longTaskUsdCeilingText(ceilingUsd: number): string {
	return `This task reached its spending limit of ${usd(ceilingUsd)}, so it stopped there.`;
}

/** What the person is told when the account already has its most unfinished long tasks. */
export function longTasksUnfinishedText(limit: number): string {
	return `This account already has ${limit === 1 ? "a long task" : `${limit} long tasks`} waiting or running, which is as many as it can have at once. Ask again once one of them finishes.`;
}

/** The account's unfinished long tasks, or null when the count failed. */
async function unfinishedFor(userId: string): Promise<number | null> {
	try {
		return await unfinishedBackgroundTasksFor(userId);
	} catch (e) {
		logger.warn({ leg: "long-task", err: e instanceof Error ? e.message : String(e) }, `[${LABEL}] unfinished-task count failed; not limiting`);
		return null;
	}
}

/** Whether the account may queue another long task: `{ ok: true }` with a free place and budget left
 *  (or a count failed), otherwise the text to tell the person. */
export async function longTaskBudgetRoom(
	user: App.Locals["user"] | undefined,
	deps: { now?: () => number; spent?: typeof longTaskTokensSpent; unfinished?: (userId: string) => Promise<number | null> } = {}
): Promise<{ ok: true } | { ok: false; text: string }> {
	const now = deps.now ?? Date.now;
	const userId = user?._id?.toString();
	if (!userId) return { ok: true };
	const unfinished = await (deps.unfinished ?? unfinishedFor)(userId);
	if (unfinished !== null && unfinished >= LONG_TASKS_UNFINISHED_PER_ACCOUNT) {
		logger.info({ leg: "long-task", unfinished, limit: LONG_TASKS_UNFINISHED_PER_ACCOUNT }, `[${LABEL}] task refused: too many unfinished`);
		return { ok: false, text: longTasksUnfinishedText(LONG_TASKS_UNFINISHED_PER_ACCOUNT) };
	}
	const spent = await (deps.spent ?? longTaskTokensSpent)(userId, now());
	if (!spent || spent.used < longTaskTokensPerDay(user)) return { ok: true };
	logger.info({ leg: "long-task", used: spent.used, limit: longTaskTokensPerDay(user) }, `[${LABEL}] task refused: budget used up`);
	return { ok: false, text: longTaskBudgetUsedText(secondsUntilReset(spent, now())) };
}

/**
 * One long-task turn's meter: what the account had spent when the turn started, plus each round as it
 * ends. The endpoint feeds it every round's usage and asks it, before the next round, whether the task
 * should stop calling tools.
 */
export interface LongTaskTurnBudget {
	/** Count a round's tokens (and store them), and what the round cost when its model has a price. */
	spend(tokens: number, usd?: number): void;
	/** True once the account's tokens or this task's dollar ceiling has been reached. */
	exhausted(): boolean;
	/** What the closing round tells the model to pass on, once exhausted. */
	closingNote(): string;
	/** Count a model round whose stream ran to its end. */
	roundEnded(): void;
	/** This turn's model rounds and tokens so far, for the task's finished event (worker/longTask.ts). */
	totals(): { rounds: number; tokens: number; usd?: number };
	/** The line each later round ends on, so the model sees what the task has spent and what is left. */
	meter(round: number, maxRounds: number): string;
}

/** The meter for a long task's turn, or undefined for any other turn. */
export async function longTaskTurnBudget(
	locals: Pick<App.Locals, "user" | "backgroundTask"> | undefined,
	deps: {
		now?: () => number;
		spent?: typeof longTaskTokensSpent;
		record?: typeof recordLongTaskTokens;
		wallMs?: number;
		/** LONG_TASK_USD_PER_TASK; undefined means no dollar ceiling. */
		usdCeiling?: number;
	} = {}
): Promise<LongTaskTurnBudget | undefined> {
	const userId = locals?.user?._id?.toString();
	if (!locals?.backgroundTask || !userId) return undefined;
	const now = deps.now ?? Date.now;
	const limit = longTaskTokensPerDay(locals.user);
	const before = await (deps.spent ?? longTaskTokensSpent)(userId, now());
	const record = deps.record ?? recordLongTaskTokens;
	let used = before?.used ?? 0;
	let logged = false;
	let rounds = 0;
	let turnTokens = 0;
	// Undefined until a priced round arrives: a task on a model priced nowhere has no known spend.
	let turnUsd: number | undefined;
	const usdCeiling = "usdCeiling" in deps ? deps.usdCeiling : longTaskUsdCeiling();
	const overUsd = () => usdCeiling !== undefined && turnUsd !== undefined && turnUsd >= usdCeiling;
	const startedAt = now();
	const wallMs = deps.wallMs ?? TURN_BUDGETS.longTask.wallMs;
	return {
		spend(tokens, cost) {
			if (cost !== undefined && cost >= 0) turnUsd = (turnUsd ?? 0) + cost;
			if (!(tokens > 0)) return;
			used += tokens;
			turnTokens += tokens;
			void record(userId, tokens, now());
		},
		roundEnded() {
			rounds++;
		},
		totals: () => ({ rounds, tokens: turnTokens, ...(turnUsd !== undefined ? { usd: turnUsd } : {}) }),
		meter(round, maxRounds) {
			const left = Math.max(0, limit - used);
			return (
				`Task meter: round ${round + 1} of ${maxRounds}, ${n(turnTokens)} tokens spent on this task` +
				(turnUsd === undefined ? "" : ` (about ${usd(turnUsd)}${usdCeiling === undefined ? "" : ` of its ${usd(usdCeiling)} limit`})`) +
				", " +
				`${n(left)} of the account's ${n(limit)} daily long-task tokens left, ` +
				`${minutes(now() - startedAt)} of ${minutes(wallMs)} used. ` +
				"Leave room to answer: the task stops calling tools at whichever limit it reaches first. Do not mention this meter."
			);
		},
		exhausted() {
			const overTokens = used >= limit;
			const over = overTokens || overUsd();
			if (over && !logged) {
				logged = true;
				if (overTokens) logger.info({ leg: "long-task", used, limit, taskId: locals.backgroundTask?.id }, `[${LABEL}] task stopped: budget used up`);
				else logger.info({ leg: "long-task", usd: turnUsd, ceilingUsd: usdCeiling, taskId: locals.backgroundTask?.id }, `[${LABEL}] task stopped: dollar ceiling reached`);
			}
			return over;
		},
		closingNote() {
			if (used < limit && overUsd() && usdCeiling !== undefined) {
				return `${longTaskUsdCeilingText(usdCeiling)} Begin your answer by telling the person that in one sentence, then give what the task has done so far and what is left.`;
			}
			const reset = before?.oldestExpiresAt ? secondsUntilReset(before, now()) : LONG_TASK_TOKEN_WINDOW_MS / 1000;
			return `${longTaskBudgetUsedText(reset)} Begin your answer by telling the person that in one sentence, then give what the task has done so far and what is left.`;
		},
	};
}

const n = (x: number) => Math.round(x).toLocaleString("en-US");
const usd = (x: number) => `$${x.toFixed(2)}`;
const minutes = (ms: number) => `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1000)} s`;

type RoundUsage = { promptTokens?: number; completionTokens?: number; totalTokens?: number };

/** Pass a round's stream through unchanged, and when its usage arrives count its tokens against `budget`
 *  (total when the provider sends one, else prompt plus completion), with what they cost at `price` when the
 *  round's model has one. A stream that runs to its end counts as one round; one that throws (a retried
 *  request) does not. No budget: the stream as it is. */
export function meterRoundTokens<T extends object>(
	stream: AsyncGenerator<T, void, void>,
	budget: LongTaskTurnBudget | undefined,
	price?: ModelPrice
): AsyncGenerator<T, void, void> {
	if (!budget) return stream;
	return (async function* () {
		for await (const out of stream) {
			const u = (out as { usage?: RoundUsage | null }).usage;
			if (u) {
				const tokens = u.totalTokens ?? (u.promptTokens ?? 0) + (u.completionTokens ?? 0);
				budget.spend(tokens, price ? roundUsd(price, u.promptTokens ?? 0, u.completionTokens ?? 0) : undefined);
			}
			yield out;
		}
		budget.roundEnded();
	})();
}

/** A tool loop's retry options with the long-task budget laid over them: once the budget is spent,
 *  `answerBy` reads as already past, so the loop's next round is the closing one whatever the kit, and
 *  `closingNote` carries what the person must hear. Before that, `roundNote` ends each later round on the
 *  budget's meter, so the model can pace itself against the round cap, the tokens and the clock. Read
 *  lazily, as the loop reads the options before each round. No budget: the options as they are. */
export function budgetedRetry<R extends { answerBy?: number; closingNote?: string; roundNote?: (round: number, maxRounds: number) => string | undefined }>(
	retry: R,
	budget: LongTaskTurnBudget | undefined
): R {
	if (!budget) return retry;
	return new Proxy(retry, {
		get(target, key, receiver) {
			if (key === "answerBy" && budget.exhausted()) return 0;
			if (key === "closingNote" && budget.exhausted()) return budget.closingNote();
			if (key === "roundNote") return (round: number, maxRounds: number) => budget.meter(round, maxRounds);
			return Reflect.get(target, key, receiver);
		},
	});
}
