/**
 * A conversation row whose doc lacks its dates, written outside the adapter, still reads back with them.
 * The sidebar groups conversations by `updatedAt`, so one row without it took every page down for the
 * account that owned it.
 */
import { describe, expect, it, afterEach } from "vitest";
import { ObjectId } from "bson";
import { sql } from "drizzle-orm";
import { collections } from "$lib/chat/server/database";
import { getDb } from "$lib/chat/server/db/client";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";

describe.sequential("a conversation's dates when its doc holds none", () => {
	afterEach(async () => {
		await cleanupTestData();
	});

	it("reads createdAt and updatedAt from the columns, as Dates", async () => {
		const id = new ObjectId();
		const at = new Date("2026-11-30T09:15:00.000Z");
		const doc = { title: "seeded by hand", model: "test-model", sessionId: "sess-date-from-column", messages: [] };
		await getDb().execute(sql`
			insert into conversations (id, session_id, created_at, updated_at, doc)
			values (${id.toHexString()}, ${"sess-date-from-column"}, ${at.toISOString()}, ${at.toISOString()}, ${JSON.stringify(doc)}::jsonb)
		`);

		const stored = await collections.conversations.findOne({ _id: id });
		expect(stored?.updatedAt).toBeInstanceOf(Date);
		expect(stored?.updatedAt.getTime()).toBe(at.getTime());
		expect(stored?.createdAt.getTime()).toBe(at.getTime());
	});

	it("keeps the doc's own date where the doc has one", async () => {
		const conv = {
			_id: new ObjectId(),
			title: "written by the app",
			model: "test-model",
			sessionId: "sess-date-from-column",
			createdAt: new Date("2026-11-01T00:00:00.000Z"),
			updatedAt: new Date("2026-11-02T00:00:00.000Z"),
			messages: [],
		};
		await collections.conversations.insertOne(conv as never);

		const stored = await collections.conversations.findOne({ _id: conv._id });
		expect(stored?.updatedAt.getTime()).toBe(conv.updatedAt.getTime());
	});
});
