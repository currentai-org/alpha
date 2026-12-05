// background_tasks' table access (schema.ts `backgroundTasks`). Raw drizzle, like generationEvents.ts.
// The worker that runs a task is worker/longTask.ts; this file is only the SQL.
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb } from "./client";
import * as schema from "./schema";

export type BackgroundTask = schema.BackgroundTaskRow;
export type BackgroundTaskState = BackgroundTask["state"];
export type BackgroundTaskFailure = NonNullable<BackgroundTask["reason"]>;

export async function createBackgroundTask(task: {
	id: string;
	conversationId: string;
	originGenerationId?: string;
	task: string;
	webSearchMode?: BackgroundTask["webSearchMode"];
}): Promise<void> {
	await getDb()
		.insert(schema.backgroundTasks)
		.values({ ...task, originGenerationId: task.originGenerationId ?? null, webSearchMode: task.webSearchMode ?? "off", state: "queued" });
}

export async function readBackgroundTask(id: string): Promise<BackgroundTask | null> {
	const rows = await getDb().select().from(schema.backgroundTasks).where(eq(schema.backgroundTasks.id, id));
	return rows[0] ?? null;
}

/**
 * Takes a queued or interrupted task for one run. Atomic, so two workers handed the same task (a pg-boss
 * retry racing a resume) cannot both run it: the loser gets null.
 */
export async function startBackgroundTask(id: string): Promise<BackgroundTask | null> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "running", updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.id, id), inArray(schema.backgroundTasks.state, ["queued", "interrupted"])))
		.returning();
	return rows[0] ?? null;
}

/** Records the turn the worker started for the task, and that the task is still alive. */
export async function touchBackgroundTask(id: string, generationId?: string): Promise<void> {
	await getDb()
		.update(schema.backgroundTasks)
		.set({ updatedAt: new Date(), ...(generationId ? { generationId } : {}) })
		.where(and(eq(schema.backgroundTasks.id, id), eq(schema.backgroundTasks.state, "running")));
}

/** Ends a task. Only from queued or running: a task the person canceled stays canceled when its run ends. */
export async function finishBackgroundTask(id: string, state: "done" | "failed", reason?: BackgroundTaskFailure): Promise<void> {
	await getDb()
		.update(schema.backgroundTasks)
		.set({ state, reason: state === "failed" ? (reason ?? "error") : null, updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.id, id), inArray(schema.backgroundTasks.state, ["queued", "running"])));
}

/**
 * Cancels a task the person no longer wants, from queued, running or interrupted. Returns the turn a running
 * task had started, for the caller to stop, or null when the task was not one of those (already ended).
 */
export async function cancelBackgroundTask(id: string, conversationId: string): Promise<{ generationId: string | null } | null> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "canceled", updatedAt: new Date() })
		.where(
			and(
				eq(schema.backgroundTasks.id, id),
				eq(schema.backgroundTasks.conversationId, conversationId),
				inArray(schema.backgroundTasks.state, ["queued", "running", "interrupted"])
			)
		)
		.returning({ generationId: schema.backgroundTasks.generationId });
	return rows[0] ?? null;
}

/** Hides a failed task's notice. False when the task is not this conversation's failed one. */
export async function dismissBackgroundTask(id: string, conversationId: string): Promise<boolean> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ dismissedAt: new Date() })
		.where(
			and(
				eq(schema.backgroundTasks.id, id),
				eq(schema.backgroundTasks.conversationId, conversationId),
				eq(schema.backgroundTasks.state, "failed")
			)
		)
		.returning({ id: schema.backgroundTasks.id });
	return rows.length > 0;
}

/** Queued tasks no worker took since `cutoff` fail as expired. Returns the ids it moved. */
export async function expireQueuedBackgroundTasks(cutoff: Date): Promise<string[]> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "failed", reason: "expired", updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.state, "queued"), lt(schema.backgroundTasks.updatedAt, cutoff)))
		.returning({ id: schema.backgroundTasks.id });
	return rows.map((r) => r.id);
}

/** A running task this worker stopped for a restart: interrupted, so the next worker's run can take it. */
export async function interruptBackgroundTask(id: string): Promise<void> {
	await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "interrupted", updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.id, id), eq(schema.backgroundTasks.state, "running")));
}

/**
 * A running task nobody has touched since `cutoff` lost its worker: it becomes interrupted, which is what
 * the conversation shows "resume?" for. Returns the ids it moved.
 */
export async function interruptStaleBackgroundTasks(cutoff: Date): Promise<string[]> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "interrupted", updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.state, "running"), lt(schema.backgroundTasks.updatedAt, cutoff)))
		.returning({ id: schema.backgroundTasks.id });
	return rows.map((r) => r.id);
}

/** A conversation's tasks, oldest first, for its page. */
export async function backgroundTasksFor(conversationId: string): Promise<BackgroundTask[]> {
	return getDb()
		.select()
		.from(schema.backgroundTasks)
		.where(eq(schema.backgroundTasks.conversationId, conversationId))
		.orderBy(asc(schema.backgroundTasks.createdAt));
}

/** Puts an interrupted task back in the queue, for "resume?". False when it was not interrupted. */
export async function requeueBackgroundTask(id: string, conversationId: string): Promise<boolean> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "queued", updatedAt: sql`now()` })
		.where(
			and(
				eq(schema.backgroundTasks.id, id),
				eq(schema.backgroundTasks.conversationId, conversationId),
				eq(schema.backgroundTasks.state, "interrupted")
			)
		)
		.returning({ id: schema.backgroundTasks.id });
	return rows.length > 0;
}

/** Puts a task the person resumed back to interrupted, when its job could not be sent: it stays resumable. */
export async function reinterruptBackgroundTask(id: string): Promise<void> {
	await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "interrupted", updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.id, id), eq(schema.backgroundTasks.state, "queued")));
}
