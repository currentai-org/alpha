import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PgBoss } from "pg-boss";

const db = vi.hoisted(() => ({
	createBackgroundTask: vi.fn(async () => {}),
	finishBackgroundTask: vi.fn(async () => {}),
	requeueBackgroundTask: vi.fn(async () => true),
	reinterruptBackgroundTask: vi.fn(async () => {}),
}));
vi.mock("$lib/chat/server/db/backgroundTasks", () => db);
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./longTask", () => ({ LONG_TASK_QUEUE: "long-task" }));

import { enqueueLongTask, resumeLongTask } from "./longTaskQueue";

// The queue only calls send; the double stands in for that one method of PgBoss.
const boss = (fn: () => Promise<unknown> = async () => "job-1") => {
	const send = vi.fn(fn);
	return { send } as unknown as Pick<PgBoss, "send"> & { send: typeof send };
};

describe("resuming an interrupted task", () => {
	beforeEach(() => {
		for (const f of Object.values(db)) f.mockClear();
		db.requeueBackgroundTask.mockResolvedValue(true);
	});

	it("requeues it under its conversation, then sends its job", async () => {
		const b = boss();
		expect(await resumeLongTask(b, "t1", "c1")).toBe(true);
		expect(db.requeueBackgroundTask).toHaveBeenCalledWith("t1", "c1");
		expect(b.send).toHaveBeenCalledWith("long-task", { taskId: "t1" });
	});

	it("sends nothing for a task that was not interrupted (another tab resumed it, or it finished)", async () => {
		db.requeueBackgroundTask.mockResolvedValue(false);
		const b = boss();
		expect(await resumeLongTask(b, "t1", "c1")).toBe(false);
		expect(b.send).not.toHaveBeenCalled();
	});

	it("a job that cannot be sent leaves the task interrupted, to resume again", async () => {
		const b = boss(async () => Promise.reject(new Error("connection refused")));
		await expect(resumeLongTask(b, "t1", "c1")).rejects.toThrow("connection refused");
		expect(db.reinterruptBackgroundTask).toHaveBeenCalledWith("t1");
	});
});

describe("queueing a new task", () => {
	it("a job that cannot be sent marks the task failed, never queued", async () => {
		const b = boss(async () => Promise.reject(new Error("queue long-task does not exist")));
		await expect(enqueueLongTask(b, { id: "t2", conversationId: "c1", task: "build it" })).rejects.toThrow();
		expect(db.createBackgroundTask).toHaveBeenCalled();
		expect(db.finishBackgroundTask).toHaveBeenCalledWith("t2", "failed");
	});
});
