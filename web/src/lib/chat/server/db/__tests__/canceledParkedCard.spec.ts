// Canceling a long task parked on a card closes the card, on real Postgres: the cancel closes the card's stored
// question as unanswered (mcp/confirm.ts expire), so an answer sent afterwards (another tab, a page not yet
// reloaded) is refused and queues nothing, and the conversation's task list names the card for the page to
// show as canceled, after a reload too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { dbConfirmStore } from "$lib/chat/server/mcp/confirm";
import { createBackgroundTask, parkBackgroundTask, readBackgroundTask, startBackgroundTask, unparkBackgroundTask } from "../backgroundTasks";
import { GET, POST } from "../../../../../routes/chat/conversation/[id]/background-tasks/+server";
import { POST as ANSWER } from "../../../../../routes/chat/conversation/[id]/elicitation/+server";

const owner = new ObjectId();
const conv = new ObjectId();
const parkedTask = "8d3f6a1c-2b7e-4c59-9a0d-5e4f3b2a1c0d";
const queuedTask = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const locals = { user: { _id: owner }, sessionId: `${owner.toString()}-session` } as unknown as App.Locals;
const params = { id: conv.toString() };

async function statusOf(p: Response | Promise<Response>): Promise<number> {
	try {
		return (await p).status;
	} catch (e) {
		return (e as { status: number }).status;
	}
}

beforeEach(async () => {
	vi.stubEnv("WORKER_LONG_TASKS", "on");
	await collections.users.insertOne({ _id: owner, username: "owner", name: "Owner", createdAt: new Date(), updatedAt: new Date() } as never);
	await collections.conversations.insertOne({
		_id: conv,
		userId: owner,
		sessionId: locals.sessionId,
		title: "a long task",
		model: "m",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await collections.mcpElicitations.deleteMany({ conversationId: conv });
	await collections.conversations.deleteMany({ _id: conv });
	await collections.users.deleteMany({ _id: owner });
});

describe("canceling a long task parked on a card", () => {
	it("closes the card: a later answer is refused and queues nothing, and the page is told the card was canceled", async () => {
		const confirmId = await dbConfirmStore(conv).open({ server: "https://mcp.example.org", tool: "send", args: { to: "x" }, message: "Send it?" });
		await createBackgroundTask({ id: parkedTask, conversationId: conv.toString(), task: "send the report" });
		await startBackgroundTask(parkedTask);
		expect(
			await parkBackgroundTask(parkedTask, { confirmId, confirmCall: "send", confirmDeadlineAt: new Date(Date.now() + 3_600_000), pausedRounds: null })
		).toBe(true);

		const cancel = new Request(`http://localhost/conversation/${conv}/background-tasks`, {
			method: "POST",
			body: JSON.stringify({ taskId: parkedTask, action: "cancel" }),
		});
		expect((await POST({ request: cancel, locals, params } as never)).status).toBe(200);
		expect(await collections.mcpElicitations.findOne({ _id: new ObjectId(confirmId) })).toMatchObject({ status: "resolved", action: "cancel" });

		// The page, loaded now or after a reload, learns the card's task was canceled.
		const listed = (await (await GET({ locals, params } as never)).json()) as { tasks: { id: string; state: string; cardId: string | null }[] };
		expect(listed.tasks).toEqual([expect.objectContaining({ id: parkedTask, state: "canceled", cardId: confirmId })]);

		// An Allow sent from a page that still showed the card is refused, and the task stays canceled.
		const answer = new Request(`http://localhost/conversation/${conv}/elicitation`, {
			method: "POST",
			body: JSON.stringify({ elicitationId: confirmId, action: "accept" }),
		});
		expect(await statusOf(ANSWER({ request: answer, locals, params } as never))).toBe(409);
		expect(await unparkBackgroundTask(confirmId)).toBeNull();
		expect((await readBackgroundTask(parkedTask))?.state).toBe("canceled");
	});

	it("a task that was not parked names no card", async () => {
		await createBackgroundTask({ id: queuedTask, conversationId: conv.toString(), task: "queued only" });
		const cancel = new Request(`http://localhost/conversation/${conv}/background-tasks`, {
			method: "POST",
			body: JSON.stringify({ taskId: queuedTask, action: "cancel" }),
		});
		expect((await POST({ request: cancel, locals, params } as never)).status).toBe(200);
		const listed = (await (await GET({ locals, params } as never)).json()) as { tasks: { cardId: string | null }[] };
		expect(listed.tasks).toEqual([expect.objectContaining({ cardId: null })]);
	});
});
