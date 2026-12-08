// background_tasks' table access (schema.ts `backgroundTasks`). Raw drizzle, like generationEvents.ts.
// The worker that runs a task is worker/longTask.ts; this file is only the SQL.
import { and, asc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { getDb } from "./client";
import * as schema from "./schema";
import type { PausedRounds } from "../endpoints/types";

export type BackgroundTask = schema.BackgroundTaskRow;
export type BackgroundTaskState = BackgroundTask["state"];
export type BackgroundTaskFailure = NonNullable<BackgroundTask["reason"]>;

export async function createBackgroundTask(task: {
	id: string;
	conversationId: string;
	originGenerationId?: string;
	task: string;
	webSearchMode?: BackgroundTask["webSearchMode"];
	/** The schedule that queued it (worker/userSchedules.ts), for a scheduled run. */
	scheduleId?: string;
}): Promise<void> {
	await getDb()
		.insert(schema.backgroundTasks)
		.values({ ...task, originGenerationId: task.originGenerationId ?? null, scheduleId: task.scheduleId ?? null, webSearchMode: task.webSearchMode ?? "off", state: "queued" });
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
 * Cancels a task the person no longer wants, from queued, running, parked or interrupted. Returns the turn a running
 * task had started, for the caller to stop, and the card a parked task waits on, for the caller to close; null when
 * the task was not one of those (already ended). The card stays on the row, so the page can show it as canceled.
 */
export async function cancelBackgroundTask(
	id: string,
	conversationId: string
): Promise<{ generationId: string | null; confirmId: string | null } | null> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "canceled", updatedAt: new Date() })
		.where(
			and(
				eq(schema.backgroundTasks.id, id),
				eq(schema.backgroundTasks.conversationId, conversationId),
				inArray(schema.backgroundTasks.state, ["queued", "running", "parked", "interrupted"])
			)
		)
		.returning({ generationId: schema.backgroundTasks.generationId, confirmId: schema.backgroundTasks.confirmId });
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

/** How many of this account's tasks are waiting for or holding a worker slot (queued or running), across all
 *  its conversations. A parked task holds no slot until its card is answered, so it is not counted. The table
 *  has no account column; a task's account is its conversation's owner. */
export async function unfinishedBackgroundTasksFor(userId: string): Promise<number> {
	const [row] = await getDb()
		.select({ n: sql<number>`count(*)::int` })
		.from(schema.backgroundTasks)
		.innerJoin(schema.conversations, eq(schema.conversations.id, schema.backgroundTasks.conversationId))
		.where(and(eq(schema.conversations.userId, userId), inArray(schema.backgroundTasks.state, ["queued", "running"])));
	return row?.n ?? 0;
}

/** This account's tasks still on their way (queued, running, or parked on a card), across all its
 *  conversations, for the sidebar: a parked one marks its conversation as waiting on the person. Joined to the
 *  conversation's owner, as unfinishedBackgroundTasksFor is. */
export async function liveBackgroundTasksFor(userId: string): Promise<{ id: string; conversationId: string; state: "queued" | "running" | "parked" }[]> {
	const rows = await getDb()
		.select({ id: schema.backgroundTasks.id, conversationId: schema.backgroundTasks.conversationId, state: schema.backgroundTasks.state })
		.from(schema.backgroundTasks)
		.innerJoin(schema.conversations, eq(schema.conversations.id, schema.backgroundTasks.conversationId))
		.where(and(eq(schema.conversations.userId, userId), inArray(schema.backgroundTasks.state, ["queued", "running", "parked"])));
	return rows as { id: string; conversationId: string; state: "queued" | "running" | "parked" }[];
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

/** The card a running task stopped at. */
export type ParkedCard = { confirmId: string; confirmCall: string; confirmDeadlineAt: Date; pausedRounds: PausedRounds | null };

/** A running task whose turn stopped at a card: parked, holding no worker slot. False when it was not running
 *  (the person canceled it meanwhile). */
export async function parkBackgroundTask(id: string, card: ParkedCard): Promise<boolean> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "parked", ...card, updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.id, id), eq(schema.backgroundTasks.state, "running")))
		.returning({ id: schema.backgroundTasks.id });
	return rows.length > 0;
}

/** Puts the task parked on card `confirmId` back in the queue, once the card is answered or expired. Returns
 *  the task's id, or null when no task is parked on it (an ordinary turn's card, or already re-queued). */
export async function unparkBackgroundTask(confirmId: string): Promise<string | null> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "queued", updatedAt: sql`now()` })
		.where(and(eq(schema.backgroundTasks.confirmId, confirmId), eq(schema.backgroundTasks.state, "parked")))
		.returning({ id: schema.backgroundTasks.id });
	return rows[0]?.id ?? null;
}

/** Parked tasks whose card's deadline has passed, for the sweep to close the card and re-queue them. */
export async function parkedPastDeadline(now: Date): Promise<{ id: string; conversationId: string; confirmId: string }[]> {
	const rows = await getDb()
		.select({ id: schema.backgroundTasks.id, conversationId: schema.backgroundTasks.conversationId, confirmId: schema.backgroundTasks.confirmId })
		.from(schema.backgroundTasks)
		.where(
			and(
				eq(schema.backgroundTasks.state, "parked"),
				isNotNull(schema.backgroundTasks.confirmId),
				lt(schema.backgroundTasks.confirmDeadlineAt, now)
			)
		);
	return rows.flatMap((r) => (r.confirmId ? [{ id: r.id, conversationId: r.conversationId, confirmId: r.confirmId }] : []));
}

/** A task whose job could not be sent after its card was answered: parked again, so the deadline sweep sends it. */
export async function reparkBackgroundTask(id: string): Promise<void> {
	await getDb()
		.update(schema.backgroundTasks)
		.set({ state: "parked", updatedAt: new Date() })
		.where(and(eq(schema.backgroundTasks.id, id), eq(schema.backgroundTasks.state, "queued"), isNotNull(schema.backgroundTasks.confirmId)));
}

/** Takes the card a resumed run answers, once: clears it from the task so a later run (a restart mid-turn) never
 *  makes the call a second time. False when another run took it first. */
export async function takeParkedCard(id: string, confirmId: string): Promise<boolean> {
	const rows = await getDb()
		.update(schema.backgroundTasks)
		.set({ confirmId: null, confirmCall: null, confirmDeadlineAt: null, pausedRounds: null })
		.where(and(eq(schema.backgroundTasks.id, id), eq(schema.backgroundTasks.confirmId, confirmId)))
		.returning({ id: schema.backgroundTasks.id });
	return rows.length > 0;
}
