// The image's one health check judges a worker by its heartbeat file and web by /healthcheck, so a worker
// container run with no check of its own (the AWS host's `docker run`) is healthy while its loop runs and
// unhealthy once it stops.
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain .mjs script, no types
import { check, healthUrl, HEARTBEAT_MAX_AGE_MS } from "../healthcheck.mjs";

function heartbeatAt(ageMs: number): string {
	const file = join(mkdtempSync(join(tmpdir(), "hc-")), "beat");
	writeFileSync(file, "x");
	const t = (Date.now() - ageMs) / 1000;
	utimesSync(file, t, t);
	return file;
}

const unreachable = vi.fn(async () => {
	throw new Error("ECONNREFUSED");
});

describe("a worker container", () => {
	it("is healthy while its heartbeat is fresh, without asking any port", async () => {
		const r = await check({ WORKER_HEARTBEAT_FILE: heartbeatAt(5_000) }, unreachable);
		expect(r.ok).toBe(true);
		expect(r.said).toMatch(/worker heartbeat \d+s old/);
		expect(unreachable).not.toHaveBeenCalled();
	});

	it("is unhealthy once its loop has stopped beating for 150 s", async () => {
		const r = await check({ WORKER_HEARTBEAT_FILE: heartbeatAt(HEARTBEAT_MAX_AGE_MS + 10_000) }, unreachable);
		expect(r.ok).toBe(false);
	});
});

describe("a web container, which has no heartbeat", () => {
	const none = { WORKER_HEARTBEAT_FILE: "/nonexistent/alpha-worker-heartbeat" };

	it("is healthy when /chat/healthcheck answers 200", async () => {
		const ok = vi.fn(async () => new Response("ok", { status: 200 }));
		expect((await check(none, ok)).ok).toBe(true);
		expect(ok).toHaveBeenCalledWith("http://127.0.0.1:3000/chat/healthcheck", expect.anything());
	});

	it("is unhealthy on a 503 or no answer", async () => {
		expect((await check(none, async () => new Response("", { status: 503 }))).ok).toBe(false);
		expect((await check(none, unreachable)).ok).toBe(false);
	});

	it("asks /healthcheck on a chat-surface build and the port it was given", () => {
		expect(healthUrl({ APP_SURFACE: "chat", PORT: "8080" })).toBe("http://127.0.0.1:8080/healthcheck");
	});
});
