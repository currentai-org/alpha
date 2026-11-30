// Memory for one turn: off, unavailable because the account's history is sealed, or on with the notes
// this turn loads. Both turn paths (native.ts and the pipeline turn in index.ts) call this and add
// the same text to their system prompt, so a model with tools and one without get the same notes.

import { flagEnabledOr } from "$lib/chat/server/flags";
import { logger } from "$lib/chat/server/logger";
import { notesMessage, selectNotes, type LoadedNote, type NoteForTurn } from "./loadNotes";

export const MEMORY_NOTES_FLAG = "memory-notes";

/** Whether memory notes exist on this deployment, for this account: the page, the menu entry and the turn. */
export function memoryNotesEnabled(): boolean {
	return flagEnabledOr(MEMORY_NOTES_FLAG, () => false);
}

export type MemoryForTurn = { state: "off" } | { state: "sealed" } | { state: "on"; text?: string; loaded: LoadedNote[] };

export type MemoryDeps = {
	listNotes(userId: string): Promise<NoteForTurn[]>;
	historySealed(owner: { userId: { toString(): string } }): Promise<boolean>;
};

const defaultDeps: MemoryDeps = {
	listNotes: async (userId) => (await import("$lib/chat/server/db/memoryNotes")).listMemoryNotes(userId),
	historySealed: async (owner) => (await import("$lib/chat/server/chat/sealedTurn")).ownerHoldsOwnHistoryKey(owner),
};

/**
 * The notes this turn loads for the person writing `message`. A guest has no notes. An account whose
 * history is sealed gets none: the server keeps notes readable, and loading them would be a readable
 * copy of what the seal promises it cannot read. A failed read leaves the turn without notes rather
 * than failing it, and is logged.
 */
export async function memoryForTurn(locals: App.Locals | undefined, message: string, deps: MemoryDeps = defaultDeps): Promise<MemoryForTurn> {
	const user = locals?.user?._id;
	if (!user || !memoryNotesEnabled()) return { state: "off" };
	try {
		if (await deps.historySealed({ userId: user })) return { state: "sealed" };
		const picked = selectNotes(await deps.listNotes(user.toString()), message);
		if (!picked.length) return { state: "on", loaded: [] };
		return { state: "on", text: notesMessage(picked.map((p) => p.note)), loaded: picked.map((p) => p.loaded) };
	} catch (err) {
		logger.warn({ leg: "memory-notes", err: err instanceof Error ? err.message : String(err) }, "[memory-notes] read failed; the turn goes on without notes");
		return { state: "off" };
	}
}

/** The system prompt with this turn's notes after it, or unchanged when none loaded. */
export function withMemory(prompt: string, memory: MemoryForTurn): string {
	return memory.state === "on" && memory.text ? `${prompt}\n\n${memory.text}` : prompt;
}
