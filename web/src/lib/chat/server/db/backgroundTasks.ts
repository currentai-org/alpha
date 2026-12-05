// background_tasks' table access (schema.ts `backgroundTasks`). Raw drizzle, like generationEvents.ts.
// The worker that runs a task is worker/longTask.ts; this file is only the SQL.
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb } from "./client";
import * as schema from "./schema";

export type BackgroundTask = schema.BackgroundTaskRow;
export type BackgroundTaskState = BackgroundTask["state"];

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

export async function finishBackgroundTask(id: string, state: "done" | "failed"): Promise<void> {
	await getDb()
		.update(schema.backgroundTasks)
		.set({ state, updatedAt: new Date() })
		.where(eq(schema.backgroundTasks.id, id));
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
