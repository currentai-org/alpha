// The long-task queue on pg-boss: the worker's side (startLongTasks) and the web's side (enqueueLongTask).
// The run itself is longTask.ts.
import type { PgBoss } from "pg-boss";
import { logger } from "$lib/chat/server/logger";
import {
	createBackgroundTask,
	finishBackgroundTask,
	parkedPastDeadline,
	reinterruptBackgroundTask,
	reparkBackgroundTask,
	requeueBackgroundTask,
	unparkBackgroundTask,
} from "$lib/chat/server/db/backgroundTasks";
import { defaultLongTaskDeps, interruptStaleTasks, LONG_TASK_QUEUE, runLongTask, type LongTaskDeps, type LongTaskJob } from "./longTask";
import { WORKER_LONG_TASKS_AT_ONCE, WORKER_LONG_TASKS_AT_ONCE_MAX } from "../../../../../config/usageLimits";

/** pg-boss's hold on a job before it hands it out again. Far past any task's turn; retries are off anyway. */
const LONG_TASK_EXPIRE_SECONDS = 2 * 60 * 60;
/** How often the worker looks for tasks whose worker died. */
const STALE_SWEEP_MS = 60_000;
/**
 * How many times a stopping worker sends one task on to the next: once. A worker that keeps restarting under a
 * task leaves it interrupted after that, for the person to resume. The count travels in the job (`restarts`)
 * and the worker sends the job itself, rather than pg-boss's retryLimit: with a retry limit, a job whose worker
 * died outright would come back on its own once pg-boss expired it, two hours later, and run a task the person
 * never chose to resume.
 */
export const LONG_TASK_RESTARTS = 1;
/** The sent-on job waits this long, so the worker taking over has started. */
const RESTART_AFTER_SECONDS = 5;

export type LongTaskBoss = Pick<PgBoss, "createQueue" | "work" | "send">;

/**
 * WORKER_LONG_TASK_CONCURRENCY: how many tasks one worker runs at once. Anything but a whole number from 1
 * to WORKER_LONG_TASKS_AT_ONCE_MAX is WORKER_LONG_TASKS_AT_ONCE (both in web/config/usageLimits.ts).
 */
export function longTaskConcurrency(env: Record<string, string | undefined>): number {
	const raw = env.WORKER_LONG_TASK_CONCURRENCY?.trim();
	const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
	return n >= 1 && n <= WORKER_LONG_TASKS_AT_ONCE_MAX ? n : WORKER_LONG_TASKS_AT_ONCE;
}

export async function startLongTasks(
	boss: LongTaskBoss,
	opts: { onDone?: () => void; deps?: LongTaskDeps; env?: Record<string, string | undefined>; sweepEveryMs?: number } = {}
): Promise<() => void> {
	const deps = opts.deps ?? (await defaultLongTaskDeps());
	// On a first boot the worker can start before web has applied the migrations, so this table may not
	// exist yet. The minute sweep below runs it again; a throw here would kill the worker instead.
	await interruptStaleTasks().catch((err) => logger.warn({ err }, "[long-task] stale sweep at start failed; the minute sweep retries"));
	// Retries off: a task's turn may have run tools, so pg-boss never runs it a second time on its own. A task
	// whose worker died is shown as interrupted, and the person chooses to resume it. A worker that is told to stop
	// ends its tasks' turns cleanly and sends each task on itself, below, once.
	await boss.createQueue(LONG_TASK_QUEUE, { policy: "standard", expireInSeconds: LONG_TASK_EXPIRE_SECONDS, retryLimit: 0 });
	await boss.work<LongTaskJob>(
		LONG_TASK_QUEUE,
		{ localConcurrency: longTaskConcurrency(opts.env ?? process.env) },
		async ([job]) => {
			try {
				const taskId = job?.data?.taskId;
				if (!taskId) return;
				const restarts = job.data.restarts ?? 0;
				if ((await runLongTask(taskId, deps)) === "restart" && restarts < LONG_TASK_RESTARTS) {
					// Sent before this handler returns: pg-boss's graceful stop waits for it, and the next worker
					// takes the job. The task is interrupted, which the run's claim accepts.
					await boss
						.send(LONG_TASK_QUEUE, { taskId, restarts: restarts + 1 } satisfies LongTaskJob, { startAfter: RESTART_AFTER_SECONDS })
						.catch((err) => logger.warn({ err, taskId }, "[long-task] could not send the task on; it stays interrupted to resume"));
				}
			} finally {
				opts.onDone?.();
			}
		}
	);
	const sweep = setInterval(() => {
		interruptStaleTasks().catch((err) => logger.warn({ err }, "[long-task] stale sweep failed"));
		wakeExpiredCards(boss, deps).catch((err) => logger.warn({ err }, "[long-task] parked-card sweep failed"));
	}, opts.sweepEveryMs ?? STALE_SWEEP_MS);
	(sweep as { unref?: () => void }).unref?.();
	return () => clearInterval(sweep);
}

/** Records a task and queues it. The row is written first, so a job never names a task that is not there. */
export async function enqueueLongTask(
	boss: Pick<PgBoss, "send">,
	task: Parameters<typeof createBackgroundTask>[0]
): Promise<void> {
	await createBackgroundTask(task);
	try {
		await boss.send(LONG_TASK_QUEUE, { taskId: task.id } satisfies LongTaskJob);
	} catch (err) {
		// Nothing will take a task whose job was never sent, so it must not read as queued.
		await finishBackgroundTask(task.id, "failed").catch(() => {});
		throw err;
	}
}

/**
 * Queues an interrupted task again, after the person chose to resume it. False when the task is not this
 * conversation's or is not interrupted (already resumed, or finished). A job that cannot be sent leaves
 * the task interrupted, so the person can try again.
 */
export async function resumeLongTask(boss: Pick<PgBoss, "send">, taskId: string, conversationId: string): Promise<boolean> {
	if (!(await requeueBackgroundTask(taskId, conversationId))) return false;
	try {
		await boss.send(LONG_TASK_QUEUE, { taskId } satisfies LongTaskJob);
	} catch (err) {
		await reinterruptBackgroundTask(taskId).catch(() => {});
		throw err;
	}
	return true;
}

/**
 * Queues the task parked on card `confirmId` again, once the card is answered or expired. False when no task
 * is parked on it. A job that cannot be sent parks the task again, so the deadline sweep sends it later.
 */
export async function unparkLongTask(boss: Pick<PgBoss, "send"> | (() => Promise<Pick<PgBoss, "send">>), confirmId: string): Promise<boolean> {
	const taskId = await unparkBackgroundTask(confirmId);
	if (!taskId) return false;
	try {
		// A getter, so an answer to an ordinary turn's card never starts the web's pg-boss.
		await (typeof boss === "function" ? await boss() : boss).send(LONG_TASK_QUEUE, { taskId } satisfies LongTaskJob);
	} catch (err) {
		await reparkBackgroundTask(taskId).catch(() => {});
		throw err;
	}
	logger.info({ taskId }, "[long-task] card answered or expired; task queued again");
	return true;
}

/** Closes each parked card past its deadline as unanswered and queues its task, whose turn then tells the
 *  person nothing ran. Run every minute with the stale sweep. */
export async function wakeExpiredCards(boss: Pick<PgBoss, "send">, deps: Pick<LongTaskDeps, "expireCard">, now: () => number = Date.now): Promise<number> {
	let woken = 0;
	for (const p of await parkedPastDeadline(new Date(now()))) {
		// False when the person answered just now: their answer stands, and the task is queued either way.
		await deps.expireCard(p.conversationId, p.confirmId);
		if (await unparkLongTask(boss, p.confirmId)) woken++;
	}
	return woken;
}

/** What the web side's pg-boss is used for: sending jobs, and writing a person's schedules (userSchedules.ts). */
export type WebBoss = Pick<PgBoss, "send" | "schedule" | "unschedule" | "previewSchedule">;

let webBoss: Promise<WebBoss> | undefined;

/**
 * The web side's pg-boss: it sends jobs and writes schedule rows, which the worker's timekeeper reads. The worker owns the schema (migrates it, supervises, runs the
 * schedules), so this one starts with all of that off. One per process, started on the first task.
 */
export function sendOnlyBoss(): Promise<WebBoss> {
	webBoss ??= (async () => {
		const { PgBoss } = await import("pg-boss");
		const connectionString = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
		if (!connectionString) throw new Error("DATABASE_URL is not set");
		const boss = new PgBoss({
			connectionString,
			schema: "pgboss",
			application_name: "alpha-web",
			supervise: false,
			schedule: false,
			migrate: false,
			createSchema: false,
		});
		boss.on("error", (err) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[long-task] pg-boss error"));
		await boss.start();
		return boss;
	})().catch((err) => {
		webBoss = undefined;
		throw err;
	});
	return webBoss;
}

/** Queues a task from a chat turn (mcp/backgroundTaskKit.ts). */
export async function enqueueLongTaskFromWeb(task: Parameters<typeof createBackgroundTask>[0]): Promise<void> {
	await enqueueLongTask(await sendOnlyBoss(), task);
}

/** Resumes an interrupted task from the conversation page (conversation/[id]/background-tasks). */
export async function resumeLongTaskFromWeb(taskId: string, conversationId: string): Promise<boolean> {
	return resumeLongTask(await sendOnlyBoss(), taskId, conversationId);
}

/** Queues a parked task again after the person answered its card (conversation/[id]/elicitation). */
export async function unparkLongTaskFromWeb(confirmId: string): Promise<boolean> {
	return unparkLongTask(sendOnlyBoss, confirmId);
}
