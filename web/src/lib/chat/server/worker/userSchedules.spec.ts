import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgBoss } from "pg-boss";

const db = vi.hoisted(() => ({
	activeUserSchedulesFor: vi.fn(async (): Promise<number> => 0),
	allActiveUserSchedules: vi.fn(async (): Promise<unknown[]> => []),
	insertUserSchedule: vi.fn(async () => {}),
	recordScheduleSkip: vi.fn(async () => {}),
	readUserSchedule: vi.fn(async (): Promise<unknown> => null),
	scheduleHasUnfinishedRun: vi.fn(async () => false),
	stopUserScheduleRow: vi.fn(async () => true),
}));
vi.mock("$lib/chat/server/db/userSchedules", () => db);
const queue = vi.hoisted(() => ({ enqueueLongTask: vi.fn(async () => {}) }));
vi.mock("./longTaskQueue", () => queue);
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
	checkSchedule,
	createUserSchedule,
	fireUserSchedule,
	minIntervalMinutes,
	ScheduleRefused,
	startUserSchedules,
	stopUserSchedule,
	USER_SCHEDULE_QUEUE,
} from "./userSchedules";
import { USER_SCHEDULE_MIN_INTERVAL_MINUTES, USER_SCHEDULES_PER_ACCOUNT } from "../../../../../config/usageLimits";

// A pg-boss that is never started: previewSchedule is pure cron arithmetic on the local clock, so the checks
// below run against the parser the worker's timekeeper uses.
const real = new PgBoss({ connectionString: "postgres://unused@127.0.0.1:1/none" });
const from = new Date("2027-01-04T08:00:00Z");

function fakeBoss() {
	return {
		previewSchedule: real.previewSchedule.bind(real),
		schedule: vi.fn(async () => {}),
		unschedule: vi.fn(async () => {}),
		send: vi.fn(async () => "job-1"),
		createQueue: vi.fn(async () => {}),
		work: vi.fn(async () => "worker-1"),
	};
}

const row = {
	id: "s1",
	userId: "u1",
	conversationId: "c1",
	cron: "0 9 * * 1-5",
	tz: "Europe/Paris",
	prompt: "Summarise yesterday's issues",
	webSearchMode: "auto" as const,
	stoppedAt: null,
	createdAt: new Date(),
};

beforeEach(() => {
	for (const f of [...Object.values(db), ...Object.values(queue)]) f.mockClear();
	db.activeUserSchedulesFor.mockResolvedValue(0);
	db.readUserSchedule.mockResolvedValue(row);
	db.scheduleHasUnfinishedRun.mockResolvedValue(false);
	db.stopUserScheduleRow.mockResolvedValue(true);
	db.allActiveUserSchedules.mockResolvedValue([]);
});

describe("which schedules are accepted", () => {
	it("takes a weekday-morning cron in the person's timezone", () => {
		expect(() => checkSchedule(real, "0 9 * * 1-5", "Europe/Paris", 60, from)).not.toThrow();
	});

	it("refuses runs closer together than the minimum gap, and allows them when the gap is lowered", () => {
		expect(() => checkSchedule(real, "*/30 * * * *", "UTC", 60, from)).toThrow(ScheduleRefused);
		expect(() => checkSchedule(real, "* * * * *", "UTC", 1, from)).not.toThrow();
	});

	it("refuses a timezone pg-boss cannot read, a seconds field and a cron that is not one", () => {
		expect(() => checkSchedule(real, "0 9 * * *", "Mars/Olympus", 60, from)).toThrow(ScheduleRefused);
		expect(() => checkSchedule(real, "0 0 9 * * *", "UTC", 60, from)).toThrow(ScheduleRefused);
		expect(() => checkSchedule(real, "every morning", "UTC", 60, from)).toThrow(ScheduleRefused);
	});

	it("reads the minimum gap from USER_SCHEDULE_MIN_INTERVAL_MINUTES only when it is a whole number from 1", () => {
		expect(minIntervalMinutes({})).toBe(USER_SCHEDULE_MIN_INTERVAL_MINUTES);
		expect(minIntervalMinutes({ USER_SCHEDULE_MIN_INTERVAL_MINUTES: "1" })).toBe(1);
		expect(minIntervalMinutes({ USER_SCHEDULE_MIN_INTERVAL_MINUTES: "0" })).toBe(USER_SCHEDULE_MIN_INTERVAL_MINUTES);
		expect(minIntervalMinutes({ USER_SCHEDULE_MIN_INTERVAL_MINUTES: "1.5" })).toBe(USER_SCHEDULE_MIN_INTERVAL_MINUTES);
	});
});

describe("creating and stopping a schedule", () => {
	it("stores it for its owner, then puts it in pg-boss keyed on its id, in its timezone, carrying only the id, a missed firing sent once", async () => {
		const b = fakeBoss();
		await createUserSchedule(b, { id: "s1", userId: "u1", conversationId: "c1", cron: " 0 9 * * 1-5 ", tz: "Europe/Paris", prompt: " go " }, {});
		expect(db.insertUserSchedule).toHaveBeenCalledWith(expect.objectContaining({ id: "s1", userId: "u1", cron: "0 9 * * 1-5", prompt: "go" }));
		expect(b.schedule).toHaveBeenCalledWith(USER_SCHEDULE_QUEUE, "0 9 * * 1-5", { scheduleId: "s1" }, { tz: "Europe/Paris", key: "s1", missed: "once" });
	});

	it("refuses one past the per-account limit before storing anything", async () => {
		db.activeUserSchedulesFor.mockResolvedValue(USER_SCHEDULES_PER_ACCOUNT);
		const b = fakeBoss();
		await expect(createUserSchedule(b, { id: "s2", userId: "u1", conversationId: "c1", cron: "0 9 * * *", tz: "UTC", prompt: "go" }, {})).rejects.toThrow(
			ScheduleRefused
		);
		expect(db.insertUserSchedule).not.toHaveBeenCalled();
		expect(b.schedule).not.toHaveBeenCalled();
	});

	it("a schedule pg-boss will not take is stopped again, so no row claims runs that never come", async () => {
		const b = fakeBoss();
		b.schedule.mockRejectedValue(new Error("Queue user-schedule not found"));
		await expect(createUserSchedule(b, { id: "s3", userId: "u1", conversationId: "c1", cron: "0 9 * * *", tz: "UTC", prompt: "go" }, {})).rejects.toThrow();
		expect(db.stopUserScheduleRow).toHaveBeenCalledWith("s3", "u1");
	});

	it("stop marks the owner's row, then removes the pg-boss schedule; someone else's schedule is left alone", async () => {
		const b = fakeBoss();
		expect(await stopUserSchedule(b, "s1", "u1")).toBe(true);
		expect(b.unschedule).toHaveBeenCalledWith(USER_SCHEDULE_QUEUE, "s1");
		db.stopUserScheduleRow.mockResolvedValue(false);
		b.unschedule.mockClear();
		expect(await stopUserSchedule(b, "s1", "intruder")).toBe(false);
		expect(b.unschedule).not.toHaveBeenCalled();
	});
});

describe("a firing", () => {
	const room = { budgetRoom: vi.fn(async () => ({ ok: true as const })), newId: () => "t1" };

	it("queues the stored prompt as a long task in the schedule's conversation, tagged with the schedule", async () => {
		const b = fakeBoss();
		expect(await fireUserSchedule(b, "s1", room)).toBe("queued");
		expect(room.budgetRoom).toHaveBeenCalledWith("u1");
		expect(queue.enqueueLongTask).toHaveBeenCalledWith(b, {
			id: "t1",
			conversationId: "c1",
			task: "Summarise yesterday's issues",
			webSearchMode: "auto",
			scheduleId: "s1",
		});
	});

	it("queues nothing after Stop, and removes the schedule pg-boss still held", async () => {
		db.readUserSchedule.mockResolvedValue({ ...row, stoppedAt: new Date() });
		const b = fakeBoss();
		expect(await fireUserSchedule(b, "s1", room)).toBe("stopped");
		expect(queue.enqueueLongTask).not.toHaveBeenCalled();
		expect(b.unschedule).toHaveBeenCalledWith(USER_SCHEDULE_QUEUE, "s1");
	});

	it("queues nothing for a deleted schedule (its conversation or account went)", async () => {
		db.readUserSchedule.mockResolvedValue(null);
		expect(await fireUserSchedule(fakeBoss(), "gone", room)).toBe("stopped");
		expect(queue.enqueueLongTask).not.toHaveBeenCalled();
	});

	it("skips while its last run is unfinished, so runs never stack", async () => {
		db.scheduleHasUnfinishedRun.mockResolvedValue(true);
		expect(await fireUserSchedule(fakeBoss(), "s1", room)).toBe("busy");
		expect(queue.enqueueLongTask).not.toHaveBeenCalled();
		expect(db.recordScheduleSkip).toHaveBeenCalledWith("s1", "busy");
	});

	it("skips when the owner's long-task budget or task limit refuses, as a chat request would be", async () => {
		const refusing = { budgetRoom: vi.fn(async () => ({ ok: false as const, text: "budget used up" })) };
		expect(await fireUserSchedule(fakeBoss(), "s1", refusing)).toBe("refused");
		expect(queue.enqueueLongTask).not.toHaveBeenCalled();
		expect(db.recordScheduleSkip).toHaveBeenCalledWith("s1", "refused");
	});
});

describe("the worker's start", () => {
	it("puts every schedule not stopped back in pg-boss, which a restore leaves without them", async () => {
		db.allActiveUserSchedules.mockResolvedValue([row, { ...row, id: "s2", cron: "30 7 * * *", tz: "UTC" }]);
		const b = fakeBoss();
		await startUserSchedules(b, { budgetRoom: async () => ({ ok: true }) });
		expect(b.createQueue).toHaveBeenCalledWith(USER_SCHEDULE_QUEUE, expect.objectContaining({ retryLimit: 0 }));
		expect(b.schedule).toHaveBeenCalledWith(USER_SCHEDULE_QUEUE, "0 9 * * 1-5", { scheduleId: "s1" }, { tz: "Europe/Paris", key: "s1", missed: "once" });
		expect(b.schedule).toHaveBeenCalledWith(USER_SCHEDULE_QUEUE, "30 7 * * *", { scheduleId: "s2" }, { tz: "UTC", key: "s2", missed: "once" });
	});

	it("starts with no table yet (a first boot before web's migrations) instead of failing", async () => {
		db.allActiveUserSchedules.mockRejectedValue(new Error('relation "user_schedules" does not exist'));
		const b = fakeBoss();
		await expect(startUserSchedules(b, { budgetRoom: async () => ({ ok: true }) })).resolves.toBeUndefined();
		expect(b.work).toHaveBeenCalled();
	});
});
