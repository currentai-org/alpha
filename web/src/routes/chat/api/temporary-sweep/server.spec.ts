/**
 * The hourly temporary-chat sweep's bearer check, with the database work replaced: the route deletes
 * chats, so only the exact `Bearer ${CRON_SECRET}` header may run it, and vercel.json's cron calls it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$env/dynamic/private", () => ({ env: { CRON_SECRET: "cron-secret" } }));
const sweepTemporaryConversations = vi.hoisted(() => vi.fn(async () => 3));
vi.mock("$lib/chat/server/temporaryChat", () => ({ sweepTemporaryConversations }));

import { GET } from "./+server";
import vercelConfig from "../../../../../vercel.json";

function runCron(authorization?: string) {
	const headers = authorization !== undefined ? { authorization } : undefined;
	return GET({ request: new Request("http://localhost/chat/api/temporary-sweep", { headers }) } as never);
}

describe("temporary-chat sweep cron", () => {
	beforeEach(() => sweepTemporaryConversations.mockClear());

	it.each([
		["no header", undefined],
		["a wrong secret", "Bearer wrong-secret"],
		["the bare secret with no scheme", "cron-secret"],
	])("answers 401 and deletes nothing for %s", async (_label, header) => {
		const res = await runCron(header);
		expect(res.status).toBe(401);
		expect(sweepTemporaryConversations).not.toHaveBeenCalled();
	});

	it("sweeps for the exact bearer and says how many chats went", async () => {
		const res = await runCron("Bearer cron-secret");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, deleted: 3 });
		expect(sweepTemporaryConversations).toHaveBeenCalledTimes(1);
	});

	it("is the cron vercel.json runs hourly", () => {
		expect((vercelConfig as { crons?: unknown[] }).crons).toContainEqual({ path: "/chat/api/temporary-sweep", schedule: "0 * * * *" });
	});
});
