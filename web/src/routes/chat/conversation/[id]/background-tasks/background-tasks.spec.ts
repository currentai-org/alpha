import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";

const owned = new ObjectId();
const loadOwnedConversation = vi.fn(async () => owned);
vi.mock("$lib/chat/server/loadOwnedConversation", () => ({
	loadOwnedConversation: (...a: unknown[]) => loadOwnedConversation(...(a as [])),
}));
const backgroundTasksFor = vi.fn();
const cancelBackgroundTask = vi.fn();
const dismissBackgroundTask = vi.fn();
vi.mock("$lib/chat/server/db/backgroundTasks", () => ({
	backgroundTasksFor: (id: string) => backgroundTasksFor(id),
	cancelBackgroundTask: (id: string, conv: string) => cancelBackgroundTask(id, conv),
	dismissBackgroundTask: (id: string, conv: string) => dismissBackgroundTask(id, conv),
}));
const markers: Array<{ filter: unknown; update: { $set: Record<string, unknown> } }> = [];
vi.mock("$lib/chat/server/database", () => ({
	collections: {
		abortedGenerations: {
			updateOne: async (filter: unknown, update: { $set: Record<string, unknown> }) => void markers.push({ filter, update }),
		},
	},
}));
const expireCard = vi.fn(async (_conv: unknown, _id: string) => true);
vi.mock("$lib/chat/server/mcp/confirm", () => ({
	dbConfirmStore: (conv: unknown) => ({ expire: (id: string) => expireCard(conv, id) }),
}));
const resumeLongTaskFromWeb = vi.fn();
vi.mock("$lib/chat/server/worker/longTaskQueue", () => ({
	resumeLongTaskFromWeb: (taskId: string, convId: string) => resumeLongTaskFromWeb(taskId, convId),
}));
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { GET, POST } from "./+server";

const TASK = "6f0c2b5e-8a51-4a0e-9a57-2f6c1f0d9b11";

function post(body: unknown) {
	const request = new Request("http://localhost/conversation/c1/background-tasks", { method: "POST", body: JSON.stringify(body) });
	return POST({ request, locals: {} as App.Locals, params: { id: owned.toString() } } as never);
}

async function statusOf(p: Response | Promise<Response>): Promise<number> {
	try {
		return (await p).status;
	} catch (e) {
		return (e as { status: number }).status;
	}
}

describe("conversation background tasks: the page sees its own tasks and resumes only an interrupted one", () => {
	beforeEach(() => {
		vi.stubEnv("WORKER_LONG_TASKS", "on");
		loadOwnedConversation.mockReset().mockResolvedValue(owned);
		backgroundTasksFor.mockReset();
		resumeLongTaskFromWeb.mockReset();
	});

	it("lists this conversation's tasks with a short preview of each", async () => {
		backgroundTasksFor.mockResolvedValue([
			{ id: TASK, state: "interrupted", task: "x".repeat(500), createdAt: new Date(0), conversationId: owned.toString() },
		]);
		const res = await GET({ locals: {} as App.Locals, params: { id: owned.toString() } } as never);
		const { tasks } = (await res.json()) as { tasks: { id: string; state: string; task: string }[] };
		expect(backgroundTasksFor).toHaveBeenCalledWith(owned.toString());
		expect(tasks).toEqual([expect.objectContaining({ id: TASK, state: "interrupted" })]);
		expect(tasks[0]!.task).toHaveLength(200);
	});

	it("where no worker runs, lists nothing and never reads the table", async () => {
		vi.stubEnv("WORKER_LONG_TASKS", "");
		const res = await GET({ locals: {} as App.Locals, params: { id: owned.toString() } } as never);
		expect(await res.json()).toEqual({ tasks: [] });
		expect(backgroundTasksFor).not.toHaveBeenCalled();
	});

	it("someone else's conversation is a 404 and resumes nothing", async () => {
		loadOwnedConversation.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
		expect(await statusOf(post({ taskId: TASK, action: "resume" }))).toBe(404);
		expect(resumeLongTaskFromWeb).not.toHaveBeenCalled();
	});

	it("resumes the task under the owned conversation's id", async () => {
		resumeLongTaskFromWeb.mockResolvedValue(true);
		const res = await post({ taskId: TASK, action: "resume" });
		expect(res.status).toBe(200);
		expect(resumeLongTaskFromWeb).toHaveBeenCalledWith(TASK, owned.toString());
	});

	it("a task that is not interrupted is a 409 the notice can read", async () => {
		resumeLongTaskFromWeb.mockResolvedValue(false);
		const res = await post({ taskId: TASK, action: "resume" });
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ ok: false, reason: "not_interrupted" });
	});

	it("a queue that refuses the job is a 503, and a malformed body a 400", async () => {
		resumeLongTaskFromWeb.mockRejectedValue(new Error("connection refused"));
		expect(await statusOf(post({ taskId: TASK, action: "resume" }))).toBe(503);
		expect(await statusOf(post({ taskId: "not-a-uuid", action: "resume" }))).toBe(400);
	});
});

describe("conversation background tasks: Cancel stops a task, and a failed one says why until dismissed", () => {
	beforeEach(() => {
		vi.stubEnv("WORKER_LONG_TASKS", "on");
		loadOwnedConversation.mockReset().mockResolvedValue(owned);
		backgroundTasksFor.mockReset();
		cancelBackgroundTask.mockReset();
		dismissBackgroundTask.mockReset();
		expireCard.mockClear();
		markers.length = 0;
	});

	it("canceling a parked task closes its card under the owned conversation, so a later answer is refused", async () => {
		const card = new ObjectId().toHexString();
		cancelBackgroundTask.mockResolvedValue({ generationId: null, confirmId: card });
		expect((await post({ taskId: TASK, action: "cancel" })).status).toBe(200);
		expect(expireCard).toHaveBeenCalledWith(owned, card);
	});

	it("canceling a task with no card closes nothing", async () => {
		cancelBackgroundTask.mockResolvedValue({ generationId: "g-task", confirmId: null });
		expect((await post({ taskId: TASK, action: "cancel" })).status).toBe(200);
		expect(expireCard).not.toHaveBeenCalled();
	});

	it("names the card only of a canceled task, for the page to show it as canceled", async () => {
		backgroundTasksFor.mockResolvedValue([
			{ id: TASK, state: "canceled", confirmId: "card-a", task: "a", createdAt: new Date(0), conversationId: owned.toString() },
			{ id: `${TASK}-b`, state: "parked", confirmId: "card-b", task: "b", createdAt: new Date(1), conversationId: owned.toString() },
		]);
		const res = await GET({ locals: {} as App.Locals, params: { id: owned.toString() } } as never);
		const { tasks } = (await res.json()) as { tasks: { cardId: string | null }[] };
		expect(tasks.map((t) => t.cardId)).toEqual(["card-a", null]);
	});

	it("lists a failed task's reason and whether its notice was dismissed", async () => {
		backgroundTasksFor.mockResolvedValue([
			{ id: TASK, state: "failed", reason: "expired", dismissedAt: null, task: "build it", createdAt: new Date(0), conversationId: owned.toString() },
		]);
		const res = await GET({ locals: {} as App.Locals, params: { id: owned.toString() } } as never);
		const { tasks } = (await res.json()) as { tasks: unknown[] };
		expect(tasks).toEqual([expect.objectContaining({ id: TASK, state: "failed", reason: "expired", dismissed: false })]);
	});

	it("canceling a running task stops its turn through the stop marker its turn watches", async () => {
		cancelBackgroundTask.mockResolvedValue({ generationId: "g-task" });
		const res = await post({ taskId: TASK, action: "cancel" });
		expect(res.status).toBe(200);
		expect(cancelBackgroundTask).toHaveBeenCalledWith(TASK, owned.toString());
		expect(markers).toHaveLength(1);
		expect(markers[0]!.filter).toEqual({ conversationId: owned });
		expect(markers[0]!.update.$set).toMatchObject({ generationId: "g-task" });
	});

	it("canceling a queued task writes no stop marker: it never posts a turn", async () => {
		cancelBackgroundTask.mockResolvedValue({ generationId: null });
		expect((await post({ taskId: TASK, action: "cancel" })).status).toBe(200);
		expect(markers).toHaveLength(0);
	});

	it("canceling a task that already ended is a 409 and stops nothing", async () => {
		cancelBackgroundTask.mockResolvedValue(null);
		const res = await post({ taskId: TASK, action: "cancel" });
		expect(res.status).toBe(409);
		expect(markers).toHaveLength(0);
	});

	it("dismisses a failed task under the owned conversation, and anything else is a 409", async () => {
		dismissBackgroundTask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		expect((await post({ taskId: TASK, action: "dismiss" })).status).toBe(200);
		expect(dismissBackgroundTask).toHaveBeenCalledWith(TASK, owned.toString());
		expect((await post({ taskId: TASK, action: "dismiss" })).status).toBe(409);
	});

	it("someone else's conversation is a 404 and cancels nothing", async () => {
		loadOwnedConversation.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
		expect(await statusOf(post({ taskId: TASK, action: "cancel" }))).toBe(404);
		expect(cancelBackgroundTask).not.toHaveBeenCalled();
	});
});
