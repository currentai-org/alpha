// pg-boss (MIT) keeps the timing of each person's recurring runs: one queue, `user-schedule`, with one keyed
// schedule per user_schedules row, read in the person's timezone. At each firing the worker queues the
// stored prompt as a long task in the person's conversation (longTaskQueue.ts enqueueLongTask), so it runs
// through the same turn, sandbox, caps and long-task budget as a task the person confirmed in chat, and the
// gateway's per-person money cap counts it as theirs. Nothing here keeps time itself.
//
// pg-boss's schema is left out of backups, so the rows are what survive a restore: the worker puts every
// schedule not stopped back in pg-boss when it starts.
import type { PgBoss } from "pg-boss";
import { logger } from "$lib/chat/server/logger";
import {
	activeUserSchedulesFor,
	allActiveUserSchedules,
	insertUserSchedule,
	readUserSchedule,
	recordScheduleSkip,
	scheduleHasUnfinishedRun,
	stopUserScheduleRow,
	type UserScheduleRow,
} from "$lib/chat/server/db/userSchedules";
import { enqueueLongTask } from "./longTaskQueue";
import { USER_SCHEDULE_MIN_INTERVAL_MINUTES, USER_SCHEDULES_PER_ACCOUNT } from "../../../../../config/usageLimits";

export const USER_SCHEDULE_QUEUE = "user-schedule";
export type UserScheduleJob = { scheduleId: string };

/** The part of pg-boss a schedule's web side uses: write and remove the schedule, and preview its runs. */
export type ScheduleWriteBoss = Pick<PgBoss, "schedule" | "unschedule" | "previewSchedule">;
/** The worker's side: it also makes the queue, works it, and queues each firing's long task. */
export type UserScheduleBoss = ScheduleWriteBoss & Pick<PgBoss, "createQueue" | "work" | "send">;

/** Why a schedule was refused, in words the person is shown as they are. */
export class ScheduleRefused extends Error {}

/** USER_SCHEDULE_MIN_INTERVAL_MINUTES, or its env override when that is a whole number from 1. */
export function minIntervalMinutes(env: Record<string, string | undefined> = process.env): number {
	const raw = env.USER_SCHEDULE_MIN_INTERVAL_MINUTES?.trim();
	const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
	return n >= 1 ? n : USER_SCHEDULE_MIN_INTERVAL_MINUTES;
}

/** How many upcoming runs are checked for the gap between them: a week of hourly runs and then some. */
const GAP_SAMPLE = 200;

/**
 * Refuses a cron that is not five plain fields, a timezone pg-boss cannot read, or runs closer together than
 * `minMinutes`. pg-boss's own preview does the parsing, so a schedule accepted here is one it will run.
 */
export function checkSchedule(boss: Pick<PgBoss, "previewSchedule">, cron: string, tz: string, minMinutes: number, from?: Date): void {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) throw new ScheduleRefused("A schedule needs a five-field cron: minute, hour, day of month, month, day of week.");
	let runs: Date[];
	try {
		runs = boss.previewSchedule(cron.trim(), { tz, count: GAP_SAMPLE, ...(from ? { from } : {}) });
	} catch (e) {
		throw new ScheduleRefused(`That schedule can't be read: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (runs.length === 0) throw new ScheduleRefused("That schedule never runs.");
	for (let i = 1; i < runs.length; i++) {
		if (runs[i].getTime() - runs[i - 1].getTime() < minMinutes * 60_000)
			throw new ScheduleRefused(`A schedule may run at most once every ${minMinutes} minutes.`);
	}
}

/**
 * Stores a schedule for its owner and puts it in pg-boss. Refused (ScheduleRefused) when the owner already has
 * USER_SCHEDULES_PER_ACCOUNT, or the cron or timezone is refused by checkSchedule. A schedule pg-boss would not
 * take is stopped again, so no row claims a schedule that never runs.
 */
export async function createUserSchedule(
	boss: ScheduleWriteBoss,
	s: { id: string; userId: string; conversationId: string; cron: string; tz: string; prompt: string; webSearchMode?: UserScheduleRow["webSearchMode"] },
	env: Record<string, string | undefined> = process.env
): Promise<void> {
	const prompt = s.prompt.trim();
	if (!prompt) throw new ScheduleRefused("A schedule needs a prompt to run.");
	if ((await activeUserSchedulesFor(s.userId)) >= USER_SCHEDULES_PER_ACCOUNT)
		throw new ScheduleRefused(`You already have ${USER_SCHEDULES_PER_ACCOUNT} schedules. Stop one in Settings first.`);
	checkSchedule(boss, s.cron, s.tz, minIntervalMinutes(env));
	await insertUserSchedule({ ...s, cron: s.cron.trim(), prompt });
	try {
		await putInBoss(boss, { id: s.id, cron: s.cron.trim(), tz: s.tz });
	} catch (err) {
		await stopUserScheduleRow(s.id, s.userId).catch(() => {});
		throw err;
	}
	logger.info({ scheduleId: s.id, cron: s.cron.trim(), tz: s.tz }, "[schedule] created");
}

/**
 * Stops the owner's schedule: no run is queued after this. False when it is not theirs or was already stopped.
 * The row is marked first, so even if pg-boss cannot be reached the next firing finds it stopped and removes
 * its own schedule.
 */
export async function stopUserSchedule(boss: Pick<PgBoss, "unschedule">, id: string, userId: string): Promise<boolean> {
	if (!(await stopUserScheduleRow(id, userId))) return false;
	await boss
		.unschedule(USER_SCHEDULE_QUEUE, id)
		.catch((err) => logger.warn({ err, scheduleId: id }, "[schedule] could not remove the pg-boss schedule; its next firing removes it"));
	logger.info({ scheduleId: id }, "[schedule] stopped");
	return true;
}

function putInBoss(boss: Pick<PgBoss, "schedule">, s: Pick<UserScheduleRow, "id" | "cron" | "tz">): Promise<void> {
	// The job carries only the row's id; the prompt stays in the row. Firings missed while no worker ran (a
	// deploy, a restart) send one run when it is back, so a morning summary comes late rather than never.
	return boss.schedule(USER_SCHEDULE_QUEUE, s.cron, { scheduleId: s.id } satisfies UserScheduleJob, { tz: s.tz, key: s.id, missed: "once" });
}

export type FireOutcome = "queued" | "stopped" | "busy" | "refused";

export interface FireDeps {
	/** Whether the owner may queue another long task now (db/longTaskTokenAllowance.ts longTaskBudgetRoom). */
	budgetRoom(userId: string): Promise<{ ok: true } | { ok: false; text: string }>;
	newId?: () => string;
}

/** One firing: queues the schedule's prompt as a long task in its conversation, unless it was stopped, its last
 *  run has not finished, or the owner's long-task budget or unfinished-task limit refuses it. */
export async function fireUserSchedule(boss: Pick<PgBoss, "send" | "unschedule">, scheduleId: string, deps: FireDeps): Promise<FireOutcome> {
	const row = await readUserSchedule(scheduleId);
	if (!row || row.stoppedAt) {
		await boss.unschedule(USER_SCHEDULE_QUEUE, scheduleId).catch(() => {});
		logger.info({ scheduleId }, "[schedule] fired for a stopped or deleted schedule; removed");
		return "stopped";
	}
	if (await scheduleHasUnfinishedRun(scheduleId)) {
		logger.info({ scheduleId }, "[schedule] last run still going; this firing skipped");
		await recordScheduleSkip(scheduleId, "busy").catch(() => {});
		return "busy";
	}
	const room = await deps.budgetRoom(row.userId);
	if (!room.ok) {
		logger.info({ scheduleId }, "[schedule] firing skipped: the owner's long-task budget or task limit refused it");
		await recordScheduleSkip(scheduleId, "refused").catch(() => {});
		return "refused";
	}
	const taskId = (deps.newId ?? (() => crypto.randomUUID()))();
	await enqueueLongTask(boss, {
		id: taskId,
		conversationId: row.conversationId,
		task: row.prompt,
		webSearchMode: row.webSearchMode,
		scheduleId,
	});
	logger.info({ scheduleId, taskId }, "[schedule] fired; run queued");
	return "queued";
}

/** The owner's budget check as the worker runs it: the account is loaded from the doc store by its id. */
async function defaultBudgetRoom(userId: string): Promise<{ ok: true } | { ok: false; text: string }> {
	const [{ collections }, { longTaskBudgetRoom }, { ObjectId }] = await Promise.all([
		import("$lib/chat/server/database"),
		import("$lib/chat/server/db/longTaskTokenAllowance"),
		import("bson"),
	]);
	if (!ObjectId.isValid(userId)) return { ok: false, text: "no such account" };
	const user = await collections.users.findOne({ _id: new ObjectId(userId) });
	if (!user) return { ok: false, text: "no such account" };
	return longTaskBudgetRoom(user);
}

/**
 * Makes the queue, works it, and puts every schedule not stopped back in pg-boss (each is keyed on its row,
 * so this changes nothing for one already there). Retries are off, as for long tasks: a firing that fails is
 * logged, and the next one comes on time.
 */
export async function startUserSchedules(boss: UserScheduleBoss, deps: Partial<FireDeps> = {}): Promise<void> {
	const fire: FireDeps = { budgetRoom: deps.budgetRoom ?? defaultBudgetRoom, ...(deps.newId ? { newId: deps.newId } : {}) };
	await boss.createQueue(USER_SCHEDULE_QUEUE, { policy: "standard", expireInSeconds: 5 * 60, retryLimit: 0 });
	await boss.work<UserScheduleJob>(USER_SCHEDULE_QUEUE, async ([job]) => {
		const scheduleId = job?.data?.scheduleId;
		if (!scheduleId) return;
		try {
			await fireUserSchedule(boss, scheduleId, fire);
		} catch (err) {
			logger.warn({ err: err instanceof Error ? err.message : String(err), scheduleId }, "[schedule] firing failed");
		}
	});
	// On a first boot the worker can start before web has applied the migrations, so the table may not exist
	// yet; there is nothing to put back then.
	const rows = await allActiveUserSchedules().catch((err) => {
		logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[schedule] could not read schedules at start");
		return [] as UserScheduleRow[];
	});
	for (const row of rows) {
		await putInBoss(boss, row).catch((err) =>
			logger.warn({ err: err instanceof Error ? err.message : String(err), scheduleId: row.id }, "[schedule] could not put a schedule back in pg-boss")
		);
	}
	if (rows.length) logger.info({ schedules: rows.length }, "[schedule] schedules in place");
}

/** How many upcoming runs the card shows. */
const CARD_RUNS = 3;

/**
 * schedule_run's check and create (mcp/scheduleKit.ts), from a chat turn: through the web's send-only pg-boss,
 * which writes schedule rows the worker's timekeeper reads.
 */
export function scheduleDepsFromWeb(
	owner: { userId: string; conversationId: string; webSearchMode?: UserScheduleRow["webSearchMode"] },
	getBoss: () => Promise<ScheduleWriteBoss> = async () => (await import("./longTaskQueue")).sendOnlyBoss(),
	env: Record<string, string | undefined> = process.env
): {
	check(cron: string, tz: string): Promise<{ ok: true; next: Date[] } | { ok: false; text: string }>;
	create(s: { cron: string; tz: string; prompt: string }): Promise<{ id: string } | { refused: string }>;
} {
	return {
		async check(cron, tz) {
			const boss = await getBoss();
			try {
				checkSchedule(boss, cron, tz, minIntervalMinutes(env));
			} catch (e) {
				if (e instanceof ScheduleRefused) return { ok: false, text: e.message };
				throw e;
			}
			return { ok: true, next: boss.previewSchedule(cron.trim(), { tz, count: CARD_RUNS }) };
		},
		async create(s) {
			const id = crypto.randomUUID();
			try {
				await createUserSchedule(await getBoss(), { id, ...owner, ...s }, env);
			} catch (e) {
				if (e instanceof ScheduleRefused) return { refused: e.message };
				throw e;
			}
			return { id };
		},
	};
}
