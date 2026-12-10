import { describe, expect, it, vi } from "vitest";
import { cleanupFirstRunDelayMs, SCHEDULED_JOBS, startSchedules, type ScheduleBoss, type ScheduledJob } from "./schedules";

function fakeBoss() {
	const handlers = new Map<string, () => Promise<void>>();
	const boss = {
		createQueue: vi.fn(async () => {}),
		schedule: vi.fn(async () => {}),
		work: vi.fn(async (name: string, handler: () => Promise<void>) => {
			handlers.set(name, handler);
			return name;
		}),
		sendAfter: vi.fn(async () => "id"),
	};
	return { boss: boss as unknown as ScheduleBoss, calls: boss, handlers };
}

describe("worker schedules", () => {
	it("schedules the daily cleanup at 03:00, the temporary-chat sweep hourly and the probes every minute, in UTC", () => {
		expect(SCHEDULED_JOBS.map((j) => [j.name, j.cron])).toEqual([
			["cleanup", "0 3 * * *"],
			["temporary-sweep", "0 * * * *"],
			["probes", "* * * * *"],
		]);
	});

	it("gives each job a singleton queue, its schedule and a handler that runs the job", async () => {
		const run = vi.fn(async () => {});
		const jobs: ScheduledJob[] = [{ name: "cleanup", cron: "0 3 * * *", run }];
		const { boss, calls, handlers } = fakeBoss();
		await startSchedules(boss, jobs, {});
		expect(calls.createQueue).toHaveBeenCalledWith("cleanup", expect.objectContaining({ policy: "singleton" }));
		expect(calls.schedule).toHaveBeenCalledWith("cleanup", "0 3 * * *", null, { tz: "UTC" });
		await handlers.get("cleanup")!();
		expect(run).toHaveBeenCalledOnce();
		expect(calls.sendAfter).not.toHaveBeenCalled();
	});

	it("sends one early cleanup only when WORKER_CLEANUP_FIRST_RUN_DELAY_MS is a whole number of at least a second", async () => {
		const jobs: ScheduledJob[] = [{ name: "cleanup", cron: "0 3 * * *", run: async () => {} }];
		const { boss, calls } = fakeBoss();
		await startSchedules(boss, jobs, { WORKER_CLEANUP_FIRST_RUN_DELAY_MS: "5000" });
		expect(calls.sendAfter).toHaveBeenCalledWith("cleanup", null, null, 5);
		for (const raw of ["", "999", "5s", "-1"]) expect(cleanupFirstRunDelayMs({ WORKER_CLEANUP_FIRST_RUN_DELAY_MS: raw })).toBeUndefined();
	});
});

describe("hosted's scheduled jobs: Vercel's crons call all three, since hosted runs no worker", () => {
	// Hosted, the no-data demo, runs on Vercel with no worker, so vercel.json's crons are the only scheduler.
	// The probes must run in one place only (warm.ts throttles them in each process's own memory), so this
	// file lands only once hosted's worker is torn down.
	it("vercel.json registers the daily cleanup, the hourly temporary-chat sweep and the minute probes, the worker's three jobs", async () => {
		const { default: vercelConfig } = await import("../../../../../vercel.json");
		expect((vercelConfig as { crons?: unknown[] }).crons ?? []).toEqual([
			{ path: "/chat/api/cleanup", schedule: "0 3 * * *" },
			{ path: "/chat/api/temporary-sweep", schedule: "0 * * * *" },
			{ path: "/chat/api/probes", schedule: "* * * * *" },
		]);
		expect(SCHEDULED_JOBS.map((job) => job.name)).toEqual(["cleanup", "temporary-sweep", "probes"]);
	});
});
