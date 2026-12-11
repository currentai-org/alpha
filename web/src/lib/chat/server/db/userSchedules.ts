// user_schedules' table access (schema.ts `userSchedules`): a person's recurring runs. Every call a person's
// request reaches is scoped to the owner, so no schedule can be read or stopped by id alone. The timing is
// pg-boss's; worker/userSchedules.ts keeps the two in step.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "./client";
import { backgroundTasks, userSchedules, type UserScheduleRow } from "./schema";

export type { UserScheduleRow };

/** One run of a schedule, as Settings lists it. */
export type UserScheduleRun = { taskId: string; state: (typeof backgroundTasks.$inferSelect)["state"]; createdAt: Date };

export async function insertUserSchedule(row: {
	id: string;
	userId: string;
	conversationId: string;
	cron: string;
	tz: string;
	prompt: string;
	webSearchMode?: UserScheduleRow["webSearchMode"];
}): Promise<void> {
	await getDb()
		.insert(userSchedules)
		.values({ ...row, webSearchMode: row.webSearchMode ?? "off" });
}

/** The schedule, whoever owns it: for the worker, which fires it. */
export async function readUserSchedule(id: string): Promise<UserScheduleRow | null> {
	const [row] = await getDb().select().from(userSchedules).where(eq(userSchedules.id, id));
	return row ?? null;
}

/** The owner's schedules that are not stopped. */
export async function activeUserSchedulesFor(userId: string): Promise<number> {
	const [row] = await getDb()
		.select({ n: sql<number>`count(*)::int` })
		.from(userSchedules)
		.where(and(eq(userSchedules.userId, userId), isNull(userSchedules.stoppedAt)));
	return row?.n ?? 0;
}

/** Every schedule not stopped, for the worker to put back in pg-boss at start. */
export async function allActiveUserSchedules(): Promise<UserScheduleRow[]> {
	return getDb().select().from(userSchedules).where(isNull(userSchedules.stoppedAt));
}

/** The owner's schedules, newest first, each with its last `runs` runs, newest first. */
export async function listUserSchedules(userId: string, runs = 5): Promise<(UserScheduleRow & { runs: UserScheduleRun[] })[]> {
	const rows = await getDb().select().from(userSchedules).where(eq(userSchedules.userId, userId)).orderBy(desc(userSchedules.createdAt));
	if (rows.length === 0) return [];
	const tasks = await getDb()
		.select({ scheduleId: backgroundTasks.scheduleId, taskId: backgroundTasks.id, state: backgroundTasks.state, createdAt: backgroundTasks.createdAt })
		.from(backgroundTasks)
		.where(inArray(backgroundTasks.scheduleId, rows.map((r) => r.id)))
		.orderBy(desc(backgroundTasks.createdAt));
	return rows.map((r) => ({
		...r,
		runs: tasks
			.filter((t) => t.scheduleId === r.id)
			.slice(0, runs)
			.map(({ taskId, state, createdAt }) => ({ taskId, state, createdAt })),
	}));
}

/** Marks the owner's schedule stopped. False when it is not theirs or was already stopped. */
export async function stopUserScheduleRow(id: string, userId: string): Promise<boolean> {
	const rows = await getDb()
		.update(userSchedules)
		.set({ stoppedAt: sql`now()` })
		.where(and(eq(userSchedules.id, id), eq(userSchedules.userId, userId), isNull(userSchedules.stoppedAt)))
		.returning({ id: userSchedules.id });
	return rows.length > 0;
}

/** Whether a run this schedule queued is still queued, running or parked: the next firing is skipped then. */
export async function scheduleHasUnfinishedRun(id: string): Promise<boolean> {
	const [row] = await getDb()
		.select({ n: sql<number>`count(*)::int` })
		.from(backgroundTasks)
		.where(and(eq(backgroundTasks.scheduleId, id), inArray(backgroundTasks.state, ["queued", "running", "parked"])));
	return (row?.n ?? 0) > 0;
}

/** Records a firing that queued nothing, for Settings to show. */
export async function recordScheduleSkip(id: string, reason: NonNullable<UserScheduleRow["lastSkipReason"]>): Promise<void> {
	await getDb().update(userSchedules).set({ lastSkippedAt: sql`now()`, lastSkipReason: reason }).where(eq(userSchedules.id, id));
}
