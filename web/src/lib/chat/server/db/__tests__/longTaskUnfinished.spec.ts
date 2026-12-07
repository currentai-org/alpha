// One account may have LONG_TASKS_UNFINISHED_PER_ACCOUNT long tasks queued or running at once, across all its
// conversations, on real Postgres: background_tasks has no account column, so the count joins each task to
// its conversation's owner (backgroundTasks.ts unfinishedBackgroundTasksFor), and the queue gate
// (longTaskTokenAllowance.ts longTaskBudgetRoom) refuses the next task with the text the person sees.
import { afterEach, describe, expect, it } from "vitest";
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { createBackgroundTask, finishBackgroundTask, parkBackgroundTask, startBackgroundTask, unfinishedBackgroundTasksFor } from "../backgroundTasks";
import { longTaskBudgetRoom } from "../longTaskTokenAllowance";
import { LONG_TASKS_UNFINISHED_PER_ACCOUNT } from "../../../../../../config/usageLimits";

const first = new ObjectId();
const second = new ObjectId();
const conversations = Array.from({ length: LONG_TASKS_UNFINISHED_PER_ACCOUNT + 3 }, () => new ObjectId());
const user = (id: ObjectId) => ({ _id: id, email: `${id.toString()}@example.org`, emailVerified: true }) as unknown as App.Locals["user"];
const noTokensSpent = async () => ({ used: 0 });

async function conversationOf(id: ObjectId, owner: ObjectId) {
	await collections.conversations.insertOne({
		_id: id,
		userId: owner,
		sessionId: `${owner.toString()}-session`,
		title: "a long task",
		model: "m",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
}

afterEach(async () => {
	await collections.conversations.deleteMany({ _id: { $in: conversations } });
	await collections.users.deleteMany({ _id: { $in: [first, second] } });
});

describe("an account's unfinished long tasks, across its conversations", () => {
	it("refuses the task past the cap with the person-facing message, while a second account still queues", async () => {
		await collections.users.insertMany([
			{ _id: first, username: "first", name: "First", createdAt: new Date(), updatedAt: new Date() },
			{ _id: second, username: "second", name: "Second", createdAt: new Date(), updatedAt: new Date() },
		] as never);
		// The first account, each task in its own conversation: one finished, one parked on a card (it holds no
		// worker slot, so it is not counted), then the cap's worth queued, one of them running.
		await conversationOf(conversations[0], first);
		await createBackgroundTask({ id: `${conversations[0]}-t`, conversationId: conversations[0].toString(), task: "old" });
		await finishBackgroundTask(`${conversations[0]}-t`, "done");
		await conversationOf(conversations[1], first);
		await createBackgroundTask({ id: `${conversations[1]}-t`, conversationId: conversations[1].toString(), task: "parked" });
		await startBackgroundTask(`${conversations[1]}-t`);
		expect(
			await parkBackgroundTask(`${conversations[1]}-t`, {
				confirmId: "c1",
				confirmCall: "call-1",
				confirmDeadlineAt: new Date(Date.now() + 60_000),
				pausedRounds: null,
			})
		).toBe(true);
		for (let i = 2; i < LONG_TASKS_UNFINISHED_PER_ACCOUNT + 2; i++) {
			await conversationOf(conversations[i], first);
			await createBackgroundTask({ id: `${conversations[i]}-t`, conversationId: conversations[i].toString(), task: `task ${i}` });
		}
		await startBackgroundTask(`${conversations[2]}-t`);
		// The second account: a conversation with nothing queued or running.
		const last = conversations[LONG_TASKS_UNFINISHED_PER_ACCOUNT + 2];
		await conversationOf(last, second);

		expect(await unfinishedBackgroundTasksFor(first.toString())).toBe(LONG_TASKS_UNFINISHED_PER_ACCOUNT);
		expect(await unfinishedBackgroundTasksFor(second.toString())).toBe(0);

		const refused = await longTaskBudgetRoom(user(first), { spent: noTokensSpent });
		expect(refused).toEqual({ ok: false, text: expect.stringContaining("waiting or running") });
		expect(await longTaskBudgetRoom(user(second), { spent: noTokensSpent })).toEqual({ ok: true });

		// Once one finishes, the first account may queue again.
		await finishBackgroundTask(`${conversations[2]}-t`, "done");
		expect(await longTaskBudgetRoom(user(first), { spent: noTokensSpent })).toEqual({ ok: true });
	});
});
