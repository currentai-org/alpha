// The memory-notes file: what the account export writes as `memory-notes.json` and what Settings →
// Memory imports, so notes taken out of one Alpha go into another, hosted or self-hosted.

export const MEMORY_NOTES_FORMAT = "alpha-memory-notes";
export const MEMORY_NOTES_SCHEMA_VERSION = 1;

export type PortableNote = { title: string; body: string; everyConversation: boolean };

export function memoryNotesFile(notes: readonly (PortableNote & { createdAt?: Date; updatedAt?: Date })[]): string {
	return JSON.stringify(
		{
			format: MEMORY_NOTES_FORMAT,
			schemaVersion: MEMORY_NOTES_SCHEMA_VERSION,
			notes: notes.map((n) => ({
				title: n.title,
				body: n.body,
				everyConversation: n.everyConversation,
				...(n.createdAt ? { createdAt: n.createdAt.toISOString() } : {}),
				...(n.updatedAt ? { updatedAt: n.updatedAt.toISOString() } : {}),
			})),
		},
		null,
		2
	);
}

/** The notes in an exported file, or why the file is not one. Lengths are checked where notes are saved. */
export function parseMemoryNotesFile(text: string): { notes: PortableNote[] } | { refused: string } {
	let doc: unknown;
	try {
		doc = JSON.parse(text);
	} catch {
		return { refused: "That file is not a memory-notes export (it is not JSON)." };
	}
	const d = doc as { format?: unknown; schemaVersion?: unknown; notes?: unknown };
	if (d?.format !== MEMORY_NOTES_FORMAT || !Array.isArray(d.notes)) {
		return { refused: "That file is not a memory-notes export. Use memory-notes.json from an Alpha account export." };
	}
	if (typeof d.schemaVersion !== "number" || d.schemaVersion > MEMORY_NOTES_SCHEMA_VERSION) {
		return { refused: "That export comes from a newer Alpha than this one. Update this Alpha, then import it." };
	}
	const notes: PortableNote[] = [];
	for (const n of d.notes as unknown[]) {
		const r = n as Partial<PortableNote>;
		if (typeof r?.title !== "string" || typeof r.body !== "string") continue;
		notes.push({ title: r.title, body: r.body, everyConversation: r.everyConversation !== false });
	}
	return { notes };
}
