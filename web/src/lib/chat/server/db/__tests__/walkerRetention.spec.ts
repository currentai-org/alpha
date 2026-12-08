/**
 * Walker retention deletes conversations, so each test names the promise it keeps. They run
 * trimWalkerConversations() against the real conversations and config tables.
 */
import { describe, expect, it, afterEach } from "vitest";
import { inArray } from "drizzle-orm";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { collections } from "$lib/chat/server/database";
import { trimWalkerConversations, WALKER_RETENTION_KEY } from "$lib/chat/server/walkerRetention";
import {
	createTestUser,
	createTestConversation,
	cleanupTestData,
} from "$lib/chat/server/api/__tests__/testHelpers";

const HOUR = 60 * 60 * 1000;
const now = new Date("2031-06-01T03:30:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * HOUR);

async function stillThere(ids: string[]): Promise<string[]> {
	const rows = await getDb()
		.select({ id: schema.conversations.id })
		.from(schema.conversations)
		.where(inArray(schema.conversations.id, ids));
	return rows.map((r) => r.id).sort();
}

/** A signed-in account with one conversation per `ages` entry (hours since last update); ids newest first. */
async function accountWith(ages: number[]) {
	const { locals, user } = await createTestUser();
	const ids: string[] = [];
	for (const h of [...ages].sort((a, b) => a - b)) {
		const conv = await createTestConversation(locals, { createdAt: hoursAgo(h + 1), updatedAt: hoursAgo(h) });
		ids.push(conv._id.toString());
	}
	return { userId: user._id.toString(), ids };
}

async function listWalkers(value: unknown) {
	await collections.config.updateOne(
		{ key: WALKER_RETENTION_KEY },
		{ $set: { value: typeof value === "string" ? value : JSON.stringify(value) } },
		{ upsert: true }
	);
}

describe.sequential("walker retention", () => {
	afterEach(async () => {
		await collections.config.deleteOne({ key: WALKER_RETENTION_KEY });
		await cleanupTestData();
	});

	it("deletes nothing when no walker account is listed", async () => {
		const walker = await accountWith([3, 4, 5, 6]);

		expect(await trimWalkerConversations(now)).toEqual({ mode: "off" });
		expect(await stillThere(walker.ids)).toEqual([...walker.ids].sort());
	});

	it("deletes nothing when the config value is not JSON", async () => {
		const walker = await accountWith([3, 4, 5]);
		await listWalkers("not json");

		expect(await trimWalkerConversations(now)).toEqual({ mode: "off" });
		expect(await stillThere(walker.ids)).toHaveLength(3);
	});

	it("keeps a listed account's newest conversations and deletes the older ones", async () => {
		const walker = await accountWith([3, 4, 5, 6, 7]);
		await listWalkers({ userIds: [walker.userId], keep: 2 });

		const report = await trimWalkerConversations(now);

		expect(await stillThere(walker.ids)).toEqual(walker.ids.slice(0, 2).sort());
		expect(report).toEqual({ mode: "trimmed", accounts: 1, deleted: 3, failed: 0 });
	});

	it("never deletes a conversation updated in the last two hours, even past the newest kept", async () => {
		const walker = await accountWith([0.5, 1, 1.5, 3]);
		await listWalkers({ userIds: [walker.userId], keep: 1 });

		await trimWalkerConversations(now);

		// 0.5 h is kept as the newest; 1 h and 1.5 h are past keep but still active; 3 h goes.
		expect(await stillThere(walker.ids)).toEqual(walker.ids.slice(0, 3).sort());
	});

	it("never touches an account that is not listed", async () => {
		const walker = await accountWith([3, 4, 5]);
		const person = await accountWith([3, 4, 5]);
		await listWalkers({ userIds: [walker.userId], keep: 1 });

		await trimWalkerConversations(now);

		expect(await stillThere(person.ids)).toEqual([...person.ids].sort());
		expect(await stillThere(walker.ids)).toEqual([walker.ids[0]]);
	});

	it("keeps ten when the row names no count", async () => {
		const walker = await accountWith(Array.from({ length: 12 }, (_, i) => 3 + i));
		await listWalkers({ userIds: [walker.userId] });

		await trimWalkerConversations(now);

		expect(await stillThere(walker.ids)).toEqual(walker.ids.slice(0, 10).sort());
	});
});
