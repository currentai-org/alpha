// The long-task queue on pg-boss: the worker's side (startLongTasks) and the web's side (enqueueLongTask).
// The run itself is longTask.ts.
import type { PgBoss } from "pg-boss";
import { logger } from "$lib/chat/server/logger";
import { createBackgroundTask } from "$lib/chat/server/db/backgroundTasks";
import { defaultLongTaskDeps, interruptStaleTasks, LONG_TASK_QUEUE, runLongTask, type LongTaskDeps, type LongTaskJob } from "./longTask";

/** pg-boss's hold on a job before it hands it out again. Far past any task's turn; retries are off anyway. */
const LONG_TASK_EXPIRE_SECONDS = 2 * 60 * 60;
/** How often the worker looks for tasks whose worker died. */
const STALE_SWEEP_MS = 60_000;

export type LongTaskBoss = Pick<PgBoss, "createQueue" | "work" | "send">;

/**
 * WORKER_LONG_TASK_CONCURRENCY: how many tasks one worker runs at once. Each is a chat turn that may run
 * code in the sandbox for minutes, so the default is small. Anything but a whole number from 1 to 16 is 2.
 */
export function longTaskConcurrency(env: Record<string, string | undefined>): number {
	const raw = env.WORKER_LONG_TASK_CONCURRENCY?.trim();
	const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
	return n >= 1 && n <= 16 ? n : 2;
}

export async function startLongTasks(
	boss: LongTaskBoss,
	opts: { onDone?: () => void; deps?: LongTaskDeps; env?: Record<string, string | undefined>; sweepEveryMs?: number } = {}
): Promise<() => void> {
	const deps = opts.deps ?? (await defaultLongTaskDeps());
	await interruptStaleTasks();
	// Retries off: a task's turn may have run tools, so pg-boss never runs it a second time on its own.
	// A task whose worker died is shown as interrupted, and the person chooses to resume it.
	await boss.createQueue(LONG_TASK_QUEUE, { policy: "standard", expireInSeconds: LONG_TASK_EXPIRE_SECONDS, retryLimit: 0 });
	await boss.work<LongTaskJob>(
		LONG_TASK_QUEUE,
		{ localConcurrency: longTaskConcurrency(opts.env ?? process.env) },
		async ([job]) => {
			try {
				if (job?.data?.taskId) await runLongTask(job.data.taskId, deps);
			} finally {
				opts.onDone?.();
			}
		}
	);
	const sweep = setInterval(() => {
		interruptStaleTasks().catch((err) => logger.warn({ err }, "[long-task] stale sweep failed"));
	}, opts.sweepEveryMs ?? STALE_SWEEP_MS);
	(sweep as { unref?: () => void }).unref?.();
	return () => clearInterval(sweep);
}

/** Records a task and queues it. The row is written first, so a job never names a task that is not there. */
export async function enqueueLongTask(
	boss: Pick<PgBoss, "send">,
	task: { id: string; conversationId: string; originGenerationId?: string; task: string }
): Promise<void> {
	await createBackgroundTask(task);
	await boss.send(LONG_TASK_QUEUE, { taskId: task.id } satisfies LongTaskJob);
}

/** Queues an interrupted task again, after the person chose to resume it. */
export async function resendLongTask(boss: Pick<PgBoss, "send">, taskId: string): Promise<void> {
	await boss.send(LONG_TASK_QUEUE, { taskId } satisfies LongTaskJob);
}
