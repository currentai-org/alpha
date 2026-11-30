// A person's memory notes: Markdown they write, read and edit in Settings → Memory. Every read and
// write here is scoped to one owner, so no call can reach another account's notes by id alone.

import { and, asc, eq } from "drizzle-orm";
import { getDb } from "./client";
import { newId } from "./ids";
import { memoryNotes, type MemoryNoteRow } from "./schema";

export type { MemoryNoteRow };

/** Notes one account may keep. A turn ranks all of them, so the cap bounds that work too. */
export const MAX_MEMORY_NOTES = 200;
export const MAX_NOTE_TITLE_CHARS = 120;
/** About two pages: a note is something to remember, not a document to search. */
export const MAX_NOTE_BODY_CHARS = 8_000;

export type MemoryNoteInput = { title: string; body: string; everyConversation?: boolean };

/** Why a note was refused, in words the Settings page shows as they are. */
export class MemoryNoteRefused extends Error {}

function checked(input: Partial<MemoryNoteInput>): Partial<MemoryNoteInput> {
	const out: Partial<MemoryNoteInput> = {};
	if (input.title !== undefined) {
		const title = input.title.trim();
		if (!title) throw new MemoryNoteRefused("A note needs a title.");
		if (title.length > MAX_NOTE_TITLE_CHARS) throw new MemoryNoteRefused(`A title can be at most ${MAX_NOTE_TITLE_CHARS} characters.`);
		out.title = title;
	}
	if (input.body !== undefined) {
		if (input.body.length > MAX_NOTE_BODY_CHARS) throw new MemoryNoteRefused(`A note can be at most ${MAX_NOTE_BODY_CHARS} characters.`);
		out.body = input.body;
	}
	if (input.everyConversation !== undefined) out.everyConversation = input.everyConversation;
	return out;
}

/** The owner's notes, oldest first, so the list keeps its order as notes are added. */
export async function listMemoryNotes(userId: string): Promise<MemoryNoteRow[]> {
	return getDb().select().from(memoryNotes).where(eq(memoryNotes.userId, userId)).orderBy(asc(memoryNotes.createdAt), asc(memoryNotes.id));
}

export async function createMemoryNote(userId: string, input: MemoryNoteInput): Promise<MemoryNoteRow> {
	const fields = checked(input);
	const existing = await getDb().$count(memoryNotes, eq(memoryNotes.userId, userId));
	if (existing >= MAX_MEMORY_NOTES) throw new MemoryNoteRefused(`You can keep at most ${MAX_MEMORY_NOTES} notes. Delete one to add another.`);
	const [row] = await getDb()
		.insert(memoryNotes)
		.values({ id: newId(), userId, title: fields.title as string, body: fields.body ?? "", everyConversation: fields.everyConversation ?? true })
		.returning();
	return row;
}

/** Changes the owner's note; null when they have no note with that id. */
export async function updateMemoryNote(userId: string, id: string, patch: Partial<MemoryNoteInput>): Promise<MemoryNoteRow | null> {
	const fields = checked(patch);
	const [row] = await getDb()
		.update(memoryNotes)
		.set({ ...fields, updatedAt: new Date() })
		.where(and(eq(memoryNotes.id, id), eq(memoryNotes.userId, userId)))
		.returning();
	return row ?? null;
}

/** Deletes the owner's note; false when they have no note with that id. */
export async function deleteMemoryNote(userId: string, id: string): Promise<boolean> {
	const rows = await getDb()
		.delete(memoryNotes)
		.where(and(eq(memoryNotes.id, id), eq(memoryNotes.userId, userId)))
		.returning({ id: memoryNotes.id });
	return rows.length > 0;
}

/**
 * Adds notes from an export to the owner's own. A note already here with the same title and text is
 * skipped, so importing the same file twice adds nothing; so is one that breaks a length limit, and
 * anything past the cap. Says how many were added and how many were not.
 */
export async function importMemoryNotes(userId: string, notes: readonly MemoryNoteInput[]): Promise<{ added: number; skipped: number }> {
	const existing = await listMemoryNotes(userId);
	const seen = new Set(existing.map((n) => `${n.title}\u0000${n.body}`));
	let room = MAX_MEMORY_NOTES - existing.length;
	const rows: (typeof memoryNotes.$inferInsert)[] = [];
	for (const note of notes) {
		let fields: Partial<MemoryNoteInput>;
		try {
			fields = checked(note);
		} catch {
			continue;
		}
		const key = `${fields.title}\u0000${fields.body ?? ""}`;
		if (room <= 0 || seen.has(key)) continue;
		seen.add(key);
		room--;
		rows.push({ id: newId(), userId, title: fields.title as string, body: fields.body ?? "", everyConversation: fields.everyConversation ?? true });
	}
	if (rows.length) await getDb().insert(memoryNotes).values(rows);
	return { added: rows.length, skipped: notes.length - rows.length };
}
