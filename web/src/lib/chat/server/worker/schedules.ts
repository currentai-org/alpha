// The background worker's scheduled jobs, on pg-boss (MIT). The worker is its own process
// (scripts/worker.ts, `node build/cli/worker.mjs` in the image), started as the `worker` service in the
// compose files. pg-boss keeps its queues and schedules in Postgres, in a schema of its own, so any
// number of worker processes share one schedule and each run goes to exactly one of them.
//
// Hosted, the no-data demo, has no worker: web/vercel.json's crons call all three routes instead. A
// deployment that runs a worker must not also take those crons, because the probes are not safe to run
// twice (warm.ts throttles them in each process's own memory).
import type { PgBoss } from "pg-boss";

/** What one scheduled job does. Each never throws: a failed run is logged and the next one still comes. */
export interface ScheduledJob {
	name: string;
	/** Five-field cron, in UTC. */
	cron: string;
	run: () => Promise<unknown>;
}

export const SCHEDULED_JOBS: readonly ScheduledJob[] = [
	// The daily TTL cleanup (dailyCleanup.ts), at 03:00 UTC.
	{
		name: "cleanup",
		cron: "0 3 * * *",
		run: async () => (await import("$lib/chat/server/dailyCleanup")).runScheduledCleanup(),
	},
	// Temporary chats whose tab never deleted them (temporaryChat.ts), hourly. Normally they are idle a
	// day before they go; the no-data demo (demo.ts) sweeps after an hour, which is what keeps its promise
	// that no chat outlives the visit. vercel.json's cron calls the same sweep (routes/chat/api/
	// temporary-sweep), so a demo with no worker keeps the promise too.
	{
		name: "temporary-sweep",
		cron: "0 * * * *",
		run: async () => (await import("$lib/chat/server/temporaryChat")).runTemporarySweep(),
	},
	// Health and SLO probes, pruning, the upstream warm and the external heartbeat (warm.ts), every minute.
	{
		name: "probes",
		cron: "* * * * *",
		run: async () => (await import("$lib/chat/server/warm")).warmAll(),
	},
];

/** The part of pg-boss this file uses, so a test can pass a fake. */
export type ScheduleBoss = Pick<PgBoss, "createQueue" | "schedule" | "work" | "sendAfter">;

/**
 * WORKER_CLEANUP_FIRST_RUN_DELAY_MS sends one cleanup that many ms after the worker starts, besides the
 * daily one, so a CI smoke sees a run in seconds. Anything but a whole number of at least one second is
 * ignored.
 */
export function cleanupFirstRunDelayMs(env: Record<string, string | undefined>): number | undefined {
	const raw = env.WORKER_CLEANUP_FIRST_RUN_DELAY_MS?.trim();
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const ms = Number(raw);
	return ms >= 1_000 ? ms : undefined;
}

/**
 * Creates each job's queue, puts its schedule in place and starts working it. A `singleton` queue holds
 * one job in flight, so a probe pass slower than a minute is not stacked on by the next one. A job's run
 * expires after 15 minutes; the cleanup on a large database is the longest, at a few minutes.
 */
export async function startSchedules(
	boss: ScheduleBoss,
	jobs: readonly ScheduledJob[] = SCHEDULED_JOBS,
	env: Record<string, string | undefined> = process.env
): Promise<void> {
	for (const job of jobs) {
		await boss.createQueue(job.name, { policy: "singleton", expireInSeconds: 15 * 60, retryLimit: 0 });
		await boss.schedule(job.name, job.cron, null, { tz: "UTC" });
		await boss.work(job.name, async () => {
			await job.run();
		});
	}
	const delay = cleanupFirstRunDelayMs(env);
	if (delay !== undefined && jobs.some((j) => j.name === "cleanup")) {
		await boss.sendAfter("cleanup", null, null, Math.ceil(delay / 1000));
	}
}
