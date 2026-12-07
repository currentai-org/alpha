// The sidebar's needs-your-input marker reads GET /api/v2/background-tasks on real Postgres: it names the
// person's tasks parked on a card, across their conversations, and never another account's. Answering the card
// (unparkBackgroundTask) takes the task off the list, and a guest gets nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { createBackgroundTask, parkBackgroundTask, startBackgroundTask, unparkBackgroundTask } from "../backgroundTasks";
import { GET } from "../../../../../routes/chat/api/v2/background-tasks/+server";

const mine = new ObjectId();
const theirs = new ObjectId();
const parkedHere = new ObjectId();
const runningHere = new ObjectId();
const parkedThere = new ObjectId();
const all = [parkedHere, runningHere, parkedThere];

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

async function park(conversation: ObjectId, confirmId: string) {
	const id = `${conversation}-t`;
	await createBackgroundTask({ id, conversationId: conversation.toString(), task: "t" });
	await startBackgroundTask(id);
	await parkBackgroundTask(id, { confirmId, confirmCall: "call", confirmDeadlineAt: new Date(Date.now() + 60_000), pausedRounds: null });
	return id;
}

async function read(locals: Partial<App.Locals>) {
	const res = await GET({ locals } as never);
	return (await res.json()) as { waiting: { taskId: string; conversationId: string }[]; open: number };
}

beforeEach(async () => {
	vi.stubEnv("WORKER_LONG_TASKS", "1");
	await collections.users.insertMany([
		{ _id: mine, username: "mine", name: "Mine", createdAt: new Date(), updatedAt: new Date() },
		{ _id: theirs, username: "theirs", name: "Theirs", createdAt: new Date(), updatedAt: new Date() },
	] as never);
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await collections.conversations.deleteMany({ _id: { $in: all } });
	await collections.users.deleteMany({ _id: { $in: [mine, theirs] } });
});

describe("the person's parked long tasks, for the sidebar marker", () => {
	it("names this account's parked task and counts its running one, never another account's, until the card is answered", async () => {
		await conversationOf(parkedHere, mine);
		await conversationOf(runningHere, mine);
		await conversationOf(parkedThere, theirs);
		const parkedId = await park(parkedHere, `${parkedHere}-card`);
		await createBackgroundTask({ id: `${runningHere}-t`, conversationId: runningHere.toString(), task: "t" });
		await startBackgroundTask(`${runningHere}-t`);
		await park(parkedThere, `${parkedThere}-card`);

		expect(await read({ user: { _id: mine } as never })).toEqual({
			waiting: [{ taskId: parkedId, conversationId: parkedHere.toString() }],
			open: 2,
		});
		expect((await read({ user: { _id: theirs } as never })).waiting.map((w) => w.conversationId)).toEqual([parkedThere.toString()]);

		await unparkBackgroundTask(`${parkedHere}-card`);
		expect(await read({ user: { _id: mine } as never })).toEqual({ waiting: [], open: 2 });
	});

	it("tells a guest session nothing", async () => {
		await conversationOf(parkedHere, mine);
		await park(parkedHere, `${parkedHere}-card`);
		expect(await read({ sessionId: `${mine.toString()}-session` })).toEqual({ waiting: [], open: 0 });
	});
});
