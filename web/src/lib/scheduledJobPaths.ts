// The addresses of the two scheduled jobs: the daily cleanup and the minute's probes. The worker runs
// both itself (lib/chat/server/worker/schedules.ts); a deployment with no worker can call these routes
// with CRON_SECRET instead. A site-only build answers 404 on each (hooks.server.ts), so a scheduler
// pointed at www does no work.
export const SCHEDULED_JOB_PATHS: readonly string[] = ['/chat/api/cleanup', '/chat/api/probes'];
