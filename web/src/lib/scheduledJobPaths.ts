// The addresses of the scheduled jobs: the daily cleanup, the hourly temporary-chat sweep and the minute's
// probes. The worker runs all three itself (lib/chat/server/worker/schedules.ts); a deployment with no
// worker can call these routes with CRON_SECRET instead, and vercel.json's cron calls the sweep. A site-only build answers 404 on each (hooks.server.ts), so a scheduler
// pointed at www does no work.
export const SCHEDULED_JOB_PATHS: readonly string[] = [
	'/chat/api/cleanup',
	'/chat/api/temporary-sweep',
	'/chat/api/probes'
];
