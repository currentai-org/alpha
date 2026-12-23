// A long task, run by the worker as the conversation's next chat turn. The person confirmed the task in
// chat; the worker posts it to the same POST /chat/conversation/[id] handler a browser posts to, as the
// conversation's owner, and reads the answer stream to its end. So the task's turn passes every guard a
// chat turn passes (input gate, output and honesty screens, the tool loop's confirmations), is saved in the
// conversation as it streams, and writes the same event log a reloaded tab follows, with no browser attached.
//
// The pg-boss job carries only the task's id. The task's state lives in background_tasks
// (db/backgroundTasks.ts), which is what the conversation reads to show "resume?" once a worker dies
// mid-task: a running task nobody has touched for STALE_AFTER_MS becomes interrupted.
//
// A worker that is told to stop (a redeploy, self-host's update timer) does not wait out a turn that may run for
// minutes: stopLongTasksForRestart stops each turn the way the stop button does, so its answer so far is saved,
// and the task goes back to interrupted for the next worker (longTaskQueue.ts sends its job again). A run of a
// task that already posted a turn picks that turn up, by continuing its answer or, when there is no answer
// text yet, by a Retry of that answer, so the conversation never carries the task's text twice and
// the sandbox workspace still holds every file the earlier run wrote.
import { enterGatewayPerson } from "$lib/chat/server/personModels";
import { ObjectId } from "bson";
import { logger } from "$lib/chat/server/logger";
import {
	expireQueuedBackgroundTasks,
	finishBackgroundTask,
	interruptBackgroundTask,
	interruptStaleBackgroundTasks,
	readBackgroundTask,
	startBackgroundTask,
	takeParkedCard,
	touchBackgroundTask,
	type BackgroundTask,
	type BackgroundTaskFailure,
} from "$lib/chat/server/db/backgroundTasks";

export const LONG_TASK_QUEUE = "long-task";
/** `restarts`: how many times a worker stopping has sent this task on again (longTaskQueue.ts). */
export type LongTaskJob = { taskId: string; restarts?: number };

/** How often a running task is marked alive. */
export const TOUCH_EVERY_MS = 30_000;
/** A running task untouched this long lost its worker. Several touches, so one slow write is not a death. */
export const STALE_AFTER_MS = 3 * 60_000;
/** A queued task no worker has taken in this long fails as expired: no worker is running, or none takes long tasks. */
export const QUEUED_EXPIRE_MS = 60 * 60_000;
/** How long a task waits for the turn that started it to end before posting its own. */
const ORIGIN_WAIT_MS = 10 * 60_000;
const ORIGIN_POLL_MS = 2_000;
/** How long a resumed task waits for the turn its card parked to end. That turn ends right after the card, so
 *  only a dead worker's turn, left marked in flight, ever runs this out. */
const PARKED_TURN_WAIT_MS = 2 * 60_000;

/** The conversation's owner, as the handler's `locals` needs them, and where the next turn hangs. */
export type TaskTarget = { locals: App.Locals; parentId: string | undefined };

export interface LongTaskDeps {
	/** Loads the conversation's owner and its newest assistant message. Null for a conversation that is gone. */
	target(conversationId: string): Promise<TaskTarget | null>;
	/** The handler, called as SvelteKit calls it. */
	post(event: { request: Request; locals: App.Locals; params: { id: string }; getClientAddress: () => string }): Promise<Response>;
	/** The id of the answer an earlier run's turn wrote, for picking that turn up. Null when the generation
	 *  never reached a saved answer. */
	cutTurn(conversationId: string, generationId: string): Promise<string | null>;
	/** The answer to a parked task's card and the arguments it showed. Null when the card is gone. A card
	 *  still open reads as a timeout: only an explicit yes runs the call. */
	cardAnswer(conversationId: string, confirmId: string): Promise<{ args: Record<string, unknown>; decision: "allow" | "deny" | "timeout" } | null>;
	/** Closes a parked task's card as unanswered, at its deadline. False when the person answered first. */
	expireCard(conversationId: string, confirmId: string): Promise<boolean>;
	/** Stops the conversation's turn running in this process, as the stop button does. */
	stopTurn(conversationId: string): void;
	/** A generation's status, to wait on the origin turn and to read the task turn's outcome. */
	generationStatus(id: string): Promise<"in_flight" | "complete" | "error" | null>;
	/** Marks the conversation written, so a page does not declare the task's long turn dead
	 *  (GENERATION_STALE_MS is measured against the conversation's updatedAt). */
	keepAlive(conversationId: string): Promise<void>;
	/** Runs `fn` as the owner's request, so account-scoped flags read as they do for that person. */
	asOwner<T>(locals: App.Locals, fn: () => Promise<T>): Promise<T>;
	/** The model rounds and tokens of the turn just drained, read inside asOwner (the turn's long-task meter). */
	turnTotals?: () => { rounds: number; tokens: number; usd?: number } | undefined;
	/** Sends the run's long_task_finished event. PostHog in production (errorTracking.ts). */
	report?: (properties: LongTaskFinished) => void;
	/** Reports an exception the run caught, which no SvelteKit error hook sees on the worker. */
	reportError?: (err: unknown, taskId: string) => void;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	newId?: () => string;
	touchEveryMs?: number;
}

/** What became of a run. `skipped`: another run had taken the task, or it was not queued. `restart`: the
 *  worker is stopping; the task is interrupted again, its turn's answer so far saved, for the next worker.
 *  `parked`: the turn stopped at a confirmation card; the answer or the card's deadline queues the task again. */
export type LongTaskOutcome = "done" | "failed" | "skipped" | "restart" | "parked";

/** What one run sends as `long_task_finished`: counts and outcomes only, never the task's text. `rounds`
 *  and `tokens` sum every turn the run posted (a picked-up turn can post twice). */
export type LongTaskFinished = {
	task_id: string;
	outcome: Exclude<LongTaskOutcome, "skipped">;
	reason?: string;
	ms: number;
	rounds: number;
	tokens: number;
	/** Estimated dollars, present only when a round's model had a price (server/modelPrice.ts). */
	usd?: number;
};

/** The tasks this process is running, so a stopping worker can end their turns. */
type Running = { conversationId: string; turn: { posted: boolean; ended: boolean }; stopped: boolean; deps: LongTaskDeps };
const running = new Map<string, Running>();

/**
 * Called when the worker is told to stop: ends every running task's turn as the stop button would, so each
 * run returns `restart` within the stop's grace period instead of being killed with its turn half done. A task
 * still waiting on the turn that started it stops waiting.
 */
export function stopLongTasksForRestart(): number {
	for (const r of running.values()) {
		r.stopped = true;
		if (r.turn.posted && !r.turn.ended) r.deps.stopTurn(r.conversationId);
	}
	return running.size;
}

/**
 * Runs one task. Never throws for the task's own failure: pg-boss would retry a throw, and a task's
 * turn is not safe to run twice (its tools may have written files). A failed task is marked failed and
 * the conversation shows it.
 */
export async function runLongTask(taskId: string, deps: LongTaskDeps): Promise<LongTaskOutcome> {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const task = await startBackgroundTask(taskId);
	if (!task) {
		logger.info({ taskId }, "[long-task] not queued or already taken; skipped");
		return "skipped";
	}
	const started = now();
	// Set once the task's own turn is posted. Before that the origin turn keeps the conversation fresh.
	const turn = { posted: false, ended: false };
	const self: Running = { conversationId: task.conversationId, turn, stopped: false, deps };
	const spent: { rounds: number; tokens: number; usd?: number } = { rounds: 0, tokens: 0 };
	const finished = (outcome: LongTaskFinished["outcome"], reason?: string) => {
		try {
			deps.report?.({ task_id: task.id, outcome, reason, ms: now() - started, rounds: spent.rounds, tokens: spent.tokens, ...(spent.usd !== undefined ? { usd: spent.usd } : {}) });
		} catch (err) {
			logger.warn({ err: err instanceof Error ? err.message : String(err), taskId }, "[long-task] could not send the finished event");
		}
	};
	running.set(task.id, self);
	const toucher = setInterval(() => {
		touchBackgroundTask(task.id).catch((err) => logger.warn({ err, taskId }, "[long-task] could not mark the task alive"));
		if (turn.posted)
			deps.keepAlive(task.conversationId).catch((err) => logger.warn({ err, taskId }, "[long-task] could not keep the conversation fresh"));
	}, deps.touchEveryMs ?? TOUCH_EVERY_MS);
	(toucher as { unref?: () => void }).unref?.();
	try {
		const result = await runTurn(task, deps, now, sleep, turn, () => self.stopped, spent);
		// The turn ended at a card (mcp/serversKit.ts `park`) and gave up this run's slot. Read from the turn, not
		// the row: an answer may already have queued the task again, and another run may have taken it.
		if (result === "parked") {
			logger.info({ taskId, ms: now() - started, generationId: task.generationId }, "[long-task] parked on a confirmation");
			finished("parked");
			return "parked";
		}
		if (self.stopped) {
			await interruptBackgroundTask(task.id);
			logger.info({ taskId, ms: now() - started, generationId: task.generationId }, "[long-task] stopped for a worker restart");
			finished("restart");
			return "restart";
		}
		// A task the person canceled stays canceled: finishBackgroundTask moves only a running one.
		const outcome = result === "done" ? "done" : "failed";
		await finishBackgroundTask(task.id, outcome, result === "done" ? undefined : result);
		logger.info({ taskId, outcome, reason: outcome === "failed" ? result : undefined, ms: now() - started, generationId: task.generationId }, "[long-task] finished");
		finished(outcome, outcome === "failed" ? result : undefined);
		return outcome;
	} catch (err) {
		if (self.stopped) {
			await interruptBackgroundTask(task.id).catch(() => {});
			finished("restart");
			return "restart";
		}
		logger.error({ err: err instanceof Error ? err.message : String(err), taskId }, "[long-task] failed");
		reportFault(deps, task.id, err);
		await finishBackgroundTask(task.id, "failed", "error").catch(() => {});
		finished("failed", "error");
		return "failed";
	} finally {
		clearInterval(toucher);
		running.delete(task.id);
	}
}

async function runTurn(
	task: BackgroundTask,
	deps: LongTaskDeps,
	now: () => number,
	sleep: (ms: number) => Promise<void>,
	turn: { posted: boolean; ended: boolean },
	stopped: () => boolean,
	spent: { rounds: number; tokens: number; usd?: number }
): Promise<"done" | "parked" | BackgroundTaskFailure> {
	// The turn that called the tool is still finishing its answer, and the next turn hangs under it.
	if (task.originGenerationId) {
		const until = now() + ORIGIN_WAIT_MS;
		while (!stopped() && (await deps.generationStatus(task.originGenerationId)) === "in_flight" && now() < until) await sleep(ORIGIN_POLL_MS);
	}
	// A card answered while the turn it parked is still writing: the resumed turn writes in that same answer, so
	// it waits for the parked turn to end, or the parked turn's last write lands over the resumed one.
	if (task.confirmId && task.generationId) {
		const until = now() + PARKED_TURN_WAIT_MS;
		while (!stopped() && (await deps.generationStatus(task.generationId)) === "in_flight" && now() < until) await sleep(ORIGIN_POLL_MS);
	}
	if (stopped()) return "error";
	// The person may have canceled it while it waited.
	if ((await readBackgroundTask(task.id))?.state !== "running") {
		logger.info({ taskId: task.id }, "[long-task] canceled before its turn; nothing posted");
		return "error";
	}
	const target = await deps.target(task.conversationId);
	if (!target) {
		logger.warn({ taskId: task.id }, "[long-task] the conversation is gone");
		return "gone";
	}
	// An earlier run of this task posted a turn and was stopped (a worker restart, or a worker that died and the
	// person resumed): pick that turn up rather than asking the task again.
	const cut = task.generationId ? await deps.cutTurn(task.conversationId, task.generationId) : null;
	// A parked task whose card was answered or expired: its turn makes the card's call first, with the
	// card's arguments. The card is taken off the task before the turn, so it is never made twice.
	const resume = await resumedCard(task, deps);
	let parked = false;
	const locals: App.Locals = {
		...target.locals,
		backgroundTask: { id: task.id, onPark: () => (parked = true), ...(resume ? { resume } : {}) },
	};
	const send = async (fields: Record<string, unknown>): Promise<{ status: number; generationId: string }> => {
		const generationId = (deps.newId ?? (() => crypto.randomUUID()))();
		task.generationId = generationId;
		await touchBackgroundTask(task.id, generationId);
		const form = new FormData();
		form.set("data", JSON.stringify({ ...fields, generationId, webSearchMode: task.webSearchMode }));
		const request = new Request(`http://worker.invalid/chat/conversation/${task.conversationId}`, { method: "POST", body: form });
		const status = await deps.asOwner(locals, async () => {
			let res: Response;
			turn.posted = true;
			turn.ended = false;
			try {
				res = await deps.post({ request, locals, params: { id: task.conversationId }, getClientAddress: () => "127.0.0.1" });
			} catch (e) {
				// SvelteKit's error() throws an HttpError carrying the status a browser would get.
				const s = (e as { status?: number }).status;
				if (typeof s === "number") return s;
				throw e;
			}
			// Nobody reads the stream; it is drained so the handler runs to its end and saves the answer.
			try {
				if (res.body) for await (const _ of res.body as unknown as AsyncIterable<Uint8Array>) void _;
			} finally {
				turn.ended = true;
				const t = deps.turnTotals?.();
				if (t) {
					spent.rounds += t.rounds;
					spent.tokens += t.tokens;
					if (t.usd !== undefined) spent.usd = (spent.usd ?? 0) + t.usd;
				}
			}
			return res.status;
		});
		turn.ended = true;
		return { status, generationId };
	};
	let sent: { status: number; generationId: string };
	if (resume && cut) {
		// The parked answer itself, written on under its card; the turn's first round is the card's call. The
		// handler reads `backgroundTask.resume` to write in place rather than beside it, as a Retry would.
		sent = await send({ id: cut, is_retry: true });
		logger.info({ taskId: task.id, status: sent.status, decision: resume.decision }, "[long-task] resumed the turn a card parked");
	} else if (cut) {
		// Continue answers 409 for an answer with no text to continue, which is where a turn stopped mid-tools
		// is; a Retry of that answer then makes a fresh one beside it, under the same question.
		sent = await send({ id: cut, is_continue: true });
		if (sent.status === 409 && !stopped()) sent = await send({ id: cut, is_retry: true });
		logger.info({ taskId: task.id, status: sent.status }, "[long-task] picked up the turn an earlier run started");
	} else {
		sent = await send({ inputs: task.task, id: target.parentId });
	}
	const { status, generationId } = sent;
	if (parked) return "parked";
	if (status !== 200) {
		logger.warn({ taskId: task.id, status }, "[long-task] the conversation handler refused the turn");
		await reportTurnFault(deps, task.id, new LongTaskTurnFailed("refused", `the handler answered ${status}`));
		return "refused";
	}
	if ((await deps.generationStatus(generationId)) === "complete") return "done";
	await reportTurnFault(deps, task.id, new LongTaskTurnFailed("error", `generation ${generationId} did not complete`));
	return "error";
}

/** What error tracking receives for a task whose turn failed without throwing: the handler refused it, or it
 *  ended without an answer. Never thrown; the run reports the failure as its outcome as well. */
export class LongTaskTurnFailed extends Error {
	constructor(
		readonly reason: "refused" | "error",
		detail: string
	) {
		super(`a long task's turn ${reason === "refused" ? "was refused" : "ended without an answer"}: ${detail}`);
		this.name = "LongTaskTurnFailed";
	}
}

function reportFault(deps: LongTaskDeps, taskId: string, err: unknown): void {
	try {
		deps.reportError?.(err, taskId);
	} catch {
		// Reporting is best-effort; the run's log line already has the failure.
	}
}

/** A turn the person ended by canceling the task is not a fault, so only a task still running is reported. */
async function reportTurnFault(deps: LongTaskDeps, taskId: string, err: LongTaskTurnFailed): Promise<void> {
	const state = await readBackgroundTask(taskId)
		.then((row) => row?.state)
		.catch(() => "running");
	if (state === "running") reportFault(deps, taskId, err);
}

/** The parked card this run answers, taken off the task. Undefined when the task was not parked, or another run
 *  took the card. */
async function resumedCard(
	task: BackgroundTask,
	deps: LongTaskDeps
): Promise<NonNullable<App.Locals["backgroundTask"]>["resume"]> {
	if (!task.confirmId || !task.confirmCall) return undefined;
	const answer = await deps.cardAnswer(task.conversationId, task.confirmId);
	if (!(await takeParkedCard(task.id, task.confirmId)) || !answer) return undefined;
	return {
		call: task.confirmCall,
		args: answer.args,
		decision: answer.decision,
		confirmId: task.confirmId,
		...(task.pausedRounds ? { rounds: task.pausedRounds } : {}),
	};
}

/** Marks the tasks whose worker died, and fails the queued ones no worker took. Run when a worker starts and
 *  every minute after. */
export async function interruptStaleTasks(now: () => number = Date.now): Promise<string[]> {
	const ids = await interruptStaleBackgroundTasks(new Date(now() - STALE_AFTER_MS));
	if (ids.length) logger.warn({ ids }, "[long-task] running tasks lost their worker; marked interrupted");
	const expired = await expireQueuedBackgroundTasks(new Date(now() - QUEUED_EXPIRE_MS));
	if (expired.length) logger.warn({ ids: expired }, "[long-task] queued tasks no worker took; marked failed (expired)");
	return ids;
}

/** The production deps: the real handler, the conversation's real owner, the real request context. */
export async function defaultLongTaskDeps(): Promise<LongTaskDeps> {
	const [
		{ POST },
		{ collections },
		{ readGeneration },
		{ runWithRequestContext, updateRequestContext, getRequestContext },
		{ accountFlagValues },
		{ flagEmail },
		{ AbortRegistry },
		{ captureServerEvent, captureServerException },
		{ dbConfirmStore },
	] = await Promise.all([
			import("../../../../routes/chat/conversation/[id]/+server"),
			import("$lib/chat/server/database"),
			import("$lib/chat/server/generations"),
			import("$lib/chat/server/requestContext"),
			import("$lib/chat/server/flags"),
			import("$lib/chat/server/flagEmail"),
			import("$lib/chat/server/abortRegistry"),
			import("$lib/chat/server/errorTracking"),
			import("$lib/chat/server/mcp/confirm"),
		]);
	return {
		turnTotals: () => getRequestContext()?.longTaskBudget?.totals(),
		report: (properties) => void captureServerEvent("long_task_finished", properties),
		reportError: (err, taskId) => void captureServerException(err, { routeId: "worker/long-task", taskId }),
		post: (event) => POST(event as never) as Promise<Response>,
		stopTurn: (conversationId) => AbortRegistry.getInstance().abort(conversationId),
		async cardAnswer(conversationId, confirmId) {
			if (!ObjectId.isValid(conversationId) || !ObjectId.isValid(confirmId)) return null;
			const doc = await collections.mcpElicitations.findOne({ _id: new ObjectId(confirmId), conversationId: new ObjectId(conversationId) });
			if (!doc?.pending) return null;
			const decision = doc.status === "pending" ? "timeout" : doc.action === "accept" ? "allow" : doc.action === "decline" ? "deny" : "timeout";
			return { args: doc.pending.args, decision };
		},
		async expireCard(conversationId, confirmId) {
			if (!ObjectId.isValid(conversationId) || !ObjectId.isValid(confirmId)) return false;
			return dbConfirmStore(new ObjectId(conversationId)).expire(confirmId);
		},
		async cutTurn(conversationId, generationId) {
			const answerId = (await readGeneration(generationId))?.messageId;
			if (!answerId || !ObjectId.isValid(conversationId)) return null;
			const conv = await collections.conversations.findOne({ _id: new ObjectId(conversationId) });
			return conv?.messages.some((m) => m.id === answerId && m.from === "assistant") ? answerId : null;
		},
		generationStatus: async (id) => (await readGeneration(id))?.status ?? null,
		async keepAlive(conversationId) {
			if (!ObjectId.isValid(conversationId)) return;
			await collections.conversations.updateOne({ _id: new ObjectId(conversationId) }, { $set: { updatedAt: new Date() } });
		},
		async target(conversationId) {
			if (!ObjectId.isValid(conversationId)) return null;
			const conv = await collections.conversations.findOne({ _id: new ObjectId(conversationId) });
			if (!conv) return null;
			const user = conv.userId ? ((await collections.users.findOne({ _id: conv.userId })) ?? undefined) : undefined;
			if (conv.userId && !user) return null;
			const sessionId = conv.sessionId ?? `worker-${conversationId}`;
			return {
				locals: { user, sessionId, isAdmin: false, token: undefined },
				parentId: conv.messages.findLast((m) => m.from === "assistant")?.id,
			};
		},
		asOwner: (locals, fn) =>
			runWithRequestContext(async () => {
				updateRequestContext({ user: locals.user?.username });
				if (locals.user?._id) {
					const accountFlags = await accountFlagValues(locals.user._id.toString(), flagEmail(locals.user));
					if (accountFlags) updateRequestContext({ accountFlags });
				}
				// Nobody is at the browser, but the task is its owner's, and so are its model calls. It runs on
				// their stored sign-in, and stops with the sign-in message once that has ended.
				await enterGatewayPerson(locals.user);
				return fn();
			}),
	};
}
