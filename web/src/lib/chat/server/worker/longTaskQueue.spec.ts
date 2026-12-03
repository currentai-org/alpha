import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/db/backgroundTasks", () => ({
	createBackgroundTask: async () => {},
	finishBackgroundTask: async () => {},
	reinterruptBackgroundTask: async () => {},
	requeueBackgroundTask: async () => {},
	// What Postgres answers before web's migrations have made the table.
	interruptStaleBackgroundTasks: async () => {
		throw new Error('relation "background_tasks" does not exist');
	},
}));

import { startLongTasks, type LongTaskBoss } from "./longTaskQueue";
import type { LongTaskDeps } from "./longTask";

describe("the worker starts before web has migrated the database", () => {
	it("still creates the long-task queue and takes work when the startup stale sweep throws", async () => {
		const calls: string[] = [];
		const boss = {
			createQueue: async () => void calls.push("createQueue"),
			work: async () => (calls.push("work"), "w1"),
			send: async () => null,
		} as unknown as LongTaskBoss;
		const stop = await startLongTasks(boss, { deps: {} as LongTaskDeps, sweepEveryMs: 3_600_000 });
		stop();
		expect(calls).toEqual(["createQueue", "work"]);
	});
});
