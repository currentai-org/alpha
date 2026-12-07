// The image's health check, for both the web server and the worker (`build/cli/worker.mjs`), so every way of
// running the image (the compose files, the AWS host, a bare `docker run`) judges a container the same way.
//
// The worker serves nothing. It writes WORKER_HEARTBEAT_FILE (/tmp/alpha-worker-heartbeat by default) once
// its schedules are in place and after every job, and the minute's probes make that once a minute. A
// container with that file is a worker, healthy while the file is under 150 seconds old. A container
// without it answers /healthcheck with 200 when it is web (/chat/healthcheck unless the build is the chat
// surface), and a worker that has not yet written its first heartbeat fails here like a web that is not
// up, which the start period allows for.
//
//   node scripts/healthcheck.mjs          exit 0 healthy, 1 not; prints what it judged by
import { statSync } from "node:fs";

export const HEARTBEAT_MAX_AGE_MS = 150_000;

export function heartbeatFile(env = process.env) {
	return env.WORKER_HEARTBEAT_FILE?.trim() || "/tmp/alpha-worker-heartbeat";
}

/** The heartbeat's age in ms, or null when there is none (a web container, or a worker not yet started). */
export function heartbeatAge(file, now = Date.now()) {
	try {
		return now - statSync(file).mtimeMs;
	} catch {
		return null;
	}
}

export function healthUrl(env = process.env) {
	return `http://127.0.0.1:${env.PORT || 3000}${env.APP_SURFACE === "chat" ? "" : "/chat"}/healthcheck`;
}

export async function check(env = process.env, fetchImpl = fetch) {
	const age = heartbeatAge(heartbeatFile(env));
	if (age !== null) {
		const s = Math.round(age / 1000);
		return { ok: age < HEARTBEAT_MAX_AGE_MS, said: `worker heartbeat ${s}s old` };
	}
	const url = healthUrl(env);
	try {
		const r = await fetchImpl(url, { signal: AbortSignal.timeout(4_000) });
		return { ok: r.ok, said: `${url} answered ${r.status}` };
	} catch (err) {
		return { ok: false, said: `${url} did not answer: ${err instanceof Error ? err.message : String(err)}` };
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { ok, said } = await check();
	console.log(said);
	process.exit(ok ? 0 : 1);
}
