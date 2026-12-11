/**
 * The background worker: one process beside web that runs the scheduled jobs
 * (src/lib/chat/server/worker/schedules.ts) from a pg-boss queue in Postgres.
 *
 *   node build/cli/worker.mjs          in the image; the compose files run it as the `worker` service
 *
 * It reads the same environment as web and needs only DATABASE_URL to start. pg-boss creates and
 * migrates its own schema, `pgboss`, on start; web's migrations own every other table, so the compose
 * files start the worker after web. SIGTERM stops taking jobs, stops each running long task's turn so its
 * answer so far is saved and the next worker picks it up (longTask.ts), and lets running jobs end for up to 20
 * seconds.
 *
 * It also runs the long tasks a person hands off in chat (src/lib/chat/server/worker/longTask.ts), each
 * as the conversation's next turn through the same handler a browser posts to, and fires people's
 * recurring runs (src/lib/chat/server/worker/userSchedules.ts), each of which queues one such task.
 *
 * It serves nothing, so its health is a heartbeat: WORKER_HEARTBEAT_FILE (/tmp/alpha-worker-heartbeat by
 * default) is written once the schedules are in place and again after every job, and the minute probes
 * make that once a minute. The image's health check (scripts/healthcheck.mjs) fails when the file is over
 * 150 seconds old.
 */
import { writeFileSync } from "node:fs";
import { PgBoss } from "pg-boss";
import { adoptAgentToken } from "./lib/agentToken.mjs";
import { adoptMasterKey } from "./lib/masterKey.mjs";
import type { ScheduledJob } from "../src/lib/chat/server/worker/schedules";

// The environment is filled in before any app module loads, because config.ts copies process.env once,
// when it is first imported. A value set after that copy (the agent profile's token from the agent-token
// volume) would never reach config, and the `one-chat-sandbox` flag, which waits on SANDBOX_URL and
// AGENT_SERVICE_TOKEN, would read as off on every long task's turn. Static imports of the app would be
// evaluated first, even when written after this, since the bundle hoists them into shared chunks; so the
// app is imported dynamically below. web's start (serve.mjs) adopts the token before it imports the server.
const env = process.env;
// deploy/'s names for the S3 key pair, as the web image's start maps them. The app reads only the AWS_*
// pair, through the AWS SDK's default chain.
if (!env.AWS_ACCESS_KEY_ID && env.FILES_ACCESS_KEY) env.AWS_ACCESS_KEY_ID = env.FILES_ACCESS_KEY;
if (!env.AWS_SECRET_ACCESS_KEY && env.FILES_SECRET_KEY) env.AWS_SECRET_ACCESS_KEY = env.FILES_SECRET_KEY;
// A long task's sandbox calls need the token. Logged to stdout: the app's logger reads config.
await adoptAgentToken(env, (msg: string) => console.log(`[worker] ${msg}`));
await adoptMasterKey(env, (msg: string) => console.log(`[worker] ${msg}`));

const [{ ready }, { logger }, { SCHEDULED_JOBS, startSchedules }, { startLongTasks }, { stopLongTasksForRestart }, { startUserSchedules }] =
	await Promise.all([
		import("../src/lib/chat/server/config"),
		import("../src/lib/chat/server/logger"),
		import("../src/lib/chat/server/worker/schedules"),
		import("../src/lib/chat/server/worker/longTaskQueue"),
		import("../src/lib/chat/server/worker/longTask"),
		import("../src/lib/chat/server/worker/userSchedules"),
	]);

const STOP_TIMEOUT_MS = 20_000;
const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE?.trim() || "/tmp/alpha-worker-heartbeat";

function heartbeat(): void {
	try {
		writeFileSync(HEARTBEAT_FILE, new Date().toISOString());
	} catch (err) {
		logger.warn({ err: err instanceof Error ? err.message : String(err), file: HEARTBEAT_FILE }, "[worker] heartbeat not written");
	}
}

const connectionString = env.DATABASE_URL?.trim();
if (!connectionString) {
	logger.error("[worker] DATABASE_URL is not set; the worker keeps its queue in Postgres");
	process.exit(2);
}

await ready;
const boss = new PgBoss({ connectionString, schema: "pgboss", application_name: "alpha-worker" });
boss.on("error", (err) => logger.error({ err: err instanceof Error ? err.message : String(err) }, "[worker] pg-boss error"));
await boss.start();
// Every job beats the heart when it finishes, failed or not: a run that throws still shows the queue is
// handing out jobs.
const jobs: ScheduledJob[] = SCHEDULED_JOBS.map((job) => ({
	...job,
	run: async () => {
		try {
			return await job.run();
		} finally {
			heartbeat();
		}
	},
}));
await startSchedules(boss, jobs);
await startLongTasks(boss, { onDone: heartbeat });
// People's recurring runs (worker/userSchedules.ts): each firing queues a long task above.
await startUserSchedules(boss);
heartbeat();
logger.info({ jobs: SCHEDULED_JOBS.map((j) => `${j.name} ${j.cron} UTC`) }, "[worker] started");

let stopping = false;
async function stop(signal: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	logger.info({ signal, longTasks: stopLongTasksForRestart() }, "[worker] stopping");
	await boss.stop({ graceful: true, timeout: STOP_TIMEOUT_MS });
	process.exit(0);
}
process.once("SIGTERM", () => void stop("SIGTERM"));
process.once("SIGINT", () => void stop("SIGINT"));
