import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import {
	createMemoryNote,
	deleteMemoryNote,
	importMemoryNotes,
	listMemoryNotes,
	MAX_MEMORY_NOTES,
	MemoryNoteRefused,
	updateMemoryNote,
} from "$lib/chat/server/db/memoryNotes";

const tag = Date.now().toString(16).slice(-8);
const alice = `mna${tag}`.padEnd(24, "0");
const bob = `mnb${tag}`.padEnd(24, "0");

beforeEach(async () => {
	await getDb().insert(schema.users).values([{ id: alice, doc: {} }, { id: bob, doc: {} }]).onConflictDoNothing();
});
afterEach(async () => {
	// The notes go with the account rows (on delete cascade).
	await getDb().delete(schema.users).where(inArray(schema.users.id, [alice, bob]));
});

describe("a person's memory notes are theirs alone", () => {
	it("another account can neither see, change nor delete a note, even with its id", async () => {
		const note = await createMemoryNote(alice, { title: "About me", body: "Vegetarian." });
		expect(await listMemoryNotes(bob)).toEqual([]);
		expect(await updateMemoryNote(bob, note.id, { body: "changed" })).toBeNull();
		expect(await deleteMemoryNote(bob, note.id)).toBe(false);
		expect((await listMemoryNotes(alice)).map((n) => n.body)).toEqual(["Vegetarian."]);
	});

	it("the owner's edit and delete are what the next read returns", async () => {
		const note = await createMemoryNote(alice, { title: "Bike", body: "Brompton", everyConversation: false });
		await updateMemoryNote(alice, note.id, { body: "Brompton, 2019", everyConversation: true });
		expect(await listMemoryNotes(alice)).toMatchObject([{ body: "Brompton, 2019", everyConversation: true }]);
		expect(await deleteMemoryNote(alice, note.id)).toBe(true);
		expect(await listMemoryNotes(alice)).toEqual([]);
	});

	it("an empty title is refused with a reason the page can show", async () => {
		await expect(createMemoryNote(alice, { title: "  ", body: "x" })).rejects.toBeInstanceOf(MemoryNoteRefused);
	});

	it("importing the same export twice adds its notes once, and never past the cap", async () => {
		const file = [
			{ title: "About me", body: "Vegetarian.", everyConversation: true },
			{ title: "Bike", body: "Brompton", everyConversation: false },
		];
		expect(await importMemoryNotes(alice, file)).toEqual({ added: 2, skipped: 0 });
		expect(await importMemoryNotes(alice, file)).toEqual({ added: 0, skipped: 2 });
		const many = Array.from({ length: MAX_MEMORY_NOTES + 5 }, (_, i) => ({ title: `n${i}`, body: "", everyConversation: false }));
		const { added } = await importMemoryNotes(alice, many);
		expect(added).toBe(MAX_MEMORY_NOTES - 2);
		expect(await listMemoryNotes(alice)).toHaveLength(MAX_MEMORY_NOTES);
	});
});
