// A long task, run by the worker as the conversation's next chat turn. The person confirmed the task in
// chat; the worker posts it to the same POST /chat/conversation/[id] handler a browser posts to, as the
// conversation's owner, and reads the answer stream to its end. So the task's turn passes every guard a
// chat turn passes (input gate, output and honesty screens, the tool loop's confirmations), is saved in the
// conversation as it streams, and writes the same event log a reloaded tab follows, with no browser attached.
//
// The pg-boss job carries only the task's id. The task's state lives in background_tasks
// (db/backgroundTasks.ts), which is what the conversation reads to show "resume?" once a worker dies
// mid-task: a running task nobody has touched for STALE_AFTER_MS becomes interrupted.
import { ObjectId } from "bson";
import { logger } from "$lib/chat/server/logger";
import {
	finishBackgroundTask,
	interruptStaleBackgroundTasks,
	startBackgroundTask,
	touchBackgroundTask,
	type BackgroundTask,
} from "$lib/chat/server/db/backgroundTasks";

export const LONG_TASK_QUEUE = "long-task";
export type LongTaskJob = { taskId: string };

/** How often a running task is marked alive. */
export const TOUCH_EVERY_MS = 30_000;
/** A running task untouched this long lost its worker. Several touches, so one slow write is not a death. */
export const STALE_AFTER_MS = 3 * 60_000;
/** How long a task waits for the turn that started it to end before posting its own. */
const ORIGIN_WAIT_MS = 10 * 60_000;
const ORIGIN_POLL_MS = 2_000;

/** The conversation's owner, as the handler's `locals` needs them, and where the next turn hangs. */
export type TaskTarget = { locals: App.Locals; parentId: string | undefined };

export interface LongTaskDeps {
	/** Loads the conversation's owner and its newest assistant message. Null for a conversation that is gone. */
	target(conversationId: string): Promise<TaskTarget | null>;
	/** The handler, called as SvelteKit calls it. */
	post(event: { request: Request; locals: App.Locals; params: { id: string }; getClientAddress: () => string }): Promise<Response>;
	/** A generation's status, to wait on the origin turn and to read the task turn's outcome. */
	generationStatus(id: string): Promise<"in_flight" | "complete" | "error" | null>;
	/** Marks the conversation written, so a page does not declare the task's long turn dead
	 *  (GENERATION_STALE_MS is measured against the conversation's updatedAt). */
	keepAlive(conversationId: string): Promise<void>;
	/** Runs `fn` as the owner's request, so account-scoped flags read as they do for that person. */
	asOwner<T>(locals: App.Locals, fn: () => Promise<T>): Promise<T>;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	newId?: () => string;
	touchEveryMs?: number;
}

/** What became of a run. `skipped`: another run had taken the task, or it was not queued. */
export type LongTaskOutcome = "done" | "failed" | "skipped";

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
	const turn = { posted: false };
	const toucher = setInterval(() => {
		touchBackgroundTask(task.id).catch((err) => logger.warn({ err, taskId }, "[long-task] could not mark the task alive"));
		if (turn.posted)
			deps.keepAlive(task.conversationId).catch((err) => logger.warn({ err, taskId }, "[long-task] could not keep the conversation fresh"));
	}, deps.touchEveryMs ?? TOUCH_EVERY_MS);
	(toucher as { unref?: () => void }).unref?.();
	try {
		const outcome = await runTurn(task, deps, now, sleep, turn);
		await finishBackgroundTask(task.id, outcome);
		logger.info({ taskId, outcome, ms: now() - started, generationId: task.generationId }, "[long-task] finished");
		return outcome;
	} catch (err) {
		logger.error({ err: err instanceof Error ? err.message : String(err), taskId }, "[long-task] failed");
		await finishBackgroundTask(task.id, "failed").catch(() => {});
		return "failed";
	} finally {
		clearInterval(toucher);
	}
}

async function runTurn(
	task: BackgroundTask,
	deps: LongTaskDeps,
	now: () => number,
	sleep: (ms: number) => Promise<void>,
	turn: { posted: boolean }
): Promise<"done" | "failed"> {
	// The turn that called the tool is still finishing its answer, and the next turn hangs under it.
	if (task.originGenerationId) {
		const until = now() + ORIGIN_WAIT_MS;
		while ((await deps.generationStatus(task.originGenerationId)) === "in_flight" && now() < until) await sleep(ORIGIN_POLL_MS);
	}
	const target = await deps.target(task.conversationId);
	if (!target) {
		logger.warn({ taskId: task.id }, "[long-task] the conversation is gone");
		return "failed";
	}
	const generationId = (deps.newId ?? (() => crypto.randomUUID()))();
	task.generationId = generationId;
	await touchBackgroundTask(task.id, generationId);
	const form = new FormData();
	form.set("data", JSON.stringify({ inputs: task.task, id: target.parentId, generationId, webSearchMode: task.webSearchMode }));
	const request = new Request(`http://worker.invalid/chat/conversation/${task.conversationId}`, { method: "POST", body: form });
	const locals: App.Locals = { ...target.locals, backgroundTask: { id: task.id } };
	const status = await deps.asOwner(locals, async () => {
		let res: Response;
		turn.posted = true;
		try {
			res = await deps.post({ request, locals, params: { id: task.conversationId }, getClientAddress: () => "127.0.0.1" });
		} catch (e) {
			// SvelteKit's error() throws an HttpError carrying the status a browser would get.
			const s = (e as { status?: number }).status;
			if (typeof s === "number") return s;
			throw e;
		}
		// Nobody reads the stream; it is drained so the handler runs to its end and saves the answer.
		if (res.body) for await (const _ of res.body as unknown as AsyncIterable<Uint8Array>) void _;
		return res.status;
	});
	if (status !== 200) {
		logger.warn({ taskId: task.id, status }, "[long-task] the conversation handler refused the turn");
		return "failed";
	}
	return (await deps.generationStatus(generationId)) === "complete" ? "done" : "failed";
}

/** Marks the tasks whose worker died. Run when a worker starts and with every probe pass. */
export async function interruptStaleTasks(now: () => number = Date.now): Promise<string[]> {
	const ids = await interruptStaleBackgroundTasks(new Date(now() - STALE_AFTER_MS));
	if (ids.length) logger.warn({ ids }, "[long-task] running tasks lost their worker; marked interrupted");
	return ids;
}

/** The production deps: the real handler, the conversation's real owner, the real request context. */
export async function defaultLongTaskDeps(): Promise<LongTaskDeps> {
	const [{ POST }, { collections }, { readGeneration }, { runWithRequestContext, updateRequestContext }, { accountFlagValues }, { flagEmail }] =
		await Promise.all([
			import("../../../../routes/chat/conversation/[id]/+server"),
			import("$lib/chat/server/database"),
			import("$lib/chat/server/generations"),
			import("$lib/chat/server/requestContext"),
			import("$lib/chat/server/flags"),
			import("$lib/chat/server/flagEmail"),
		]);
	return {
		post: (event) => POST(event as never) as Promise<Response>,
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
				return fn();
			}),
	};
}
