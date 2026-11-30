import { error, fail, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import {
	createMemoryNote,
	deleteMemoryNote,
	importMemoryNotes,
	listMemoryNotes,
	MAX_MEMORY_NOTES,
	MAX_NOTE_BODY_CHARS,
	MAX_NOTE_TITLE_CHARS,
	MemoryNoteRefused,
	updateMemoryNote,
} from "$lib/chat/server/db/memoryNotes";
import { memoryNotesEnabled } from "$lib/chat/server/memory/forTurn";
import { parseMemoryNotesFile } from "$lib/chat/shared/memoryNotesFile";
import type { Actions, PageServerLoad } from "./$types";

// Settings → Memory: the person's notes, which a turn loads when they fit the message (memory/forTurn.ts).
// The same gate as the nav entry, so a visitor who has the URL anyway lands on Settings.
function owner(locals: App.Locals): string {
	const id = locals.user?._id?.toString();
	if (!id || !memoryNotesEnabled()) redirect(302, `${base}/settings`);
	return id;
}

export const load: PageServerLoad = async ({ locals }) => {
	const userId = owner(locals);
	const notes = await listMemoryNotes(userId);
	return {
		notes: notes.map((n) => ({ id: n.id, title: n.title, body: n.body, everyConversation: n.everyConversation, updatedAt: n.updatedAt.toISOString() })),
		limits: { notes: MAX_MEMORY_NOTES, title: MAX_NOTE_TITLE_CHARS, body: MAX_NOTE_BODY_CHARS },
	};
};

const text = (form: FormData, key: string) => {
	const v = form.get(key);
	return typeof v === "string" ? v : undefined;
};

async function refusalAsFailure<T>(run: () => Promise<T>) {
	try {
		return await run();
	} catch (err) {
		if (err instanceof MemoryNoteRefused) return fail(400, { message: err.message });
		throw err;
	}
}

export const actions: Actions = {
	create: async ({ locals, request }) => {
		const userId = owner(locals);
		const form = await request.formData();
		return refusalAsFailure(async () => {
			const note = await createMemoryNote(userId, { title: text(form, "title") ?? "", body: text(form, "body") ?? "", everyConversation: form.get("everyConversation") === "on" });
			return { saved: note.id };
		});
	},
	update: async ({ locals, request }) => {
		const userId = owner(locals);
		const form = await request.formData();
		const id = text(form, "id");
		if (!id) error(400, "Which note?");
		return refusalAsFailure(async () => {
			const note = await updateMemoryNote(userId, id, {
				title: text(form, "title"),
				body: text(form, "body"),
				// A checkbox sends nothing when unticked, so the form says it carries the toggle.
				everyConversation: form.has("hasToggle") ? form.get("everyConversation") === "on" : undefined,
			});
			if (!note) error(404, "No such note");
			return { saved: note.id };
		});
	},
	import: async ({ locals, request }) => {
		const userId = owner(locals);
		const file = (await request.formData()).get("file");
		if (!(file instanceof File) || file.size === 0) return fail(400, { message: "Choose the memory-notes.json file from an account export." });
		// A file far past 200 notes of 8,000 characters is not an export of this page.
		if (file.size > 4_000_000) return fail(400, { message: "That file is too large to be a memory-notes export." });
		const parsed = parseMemoryNotesFile(await file.text());
		if ("refused" in parsed) return fail(400, { message: parsed.refused });
		const { added, skipped } = await importMemoryNotes(userId, parsed.notes);
		return { imported: { added, skipped } };
	},
	delete: async ({ locals, request }) => {
		const userId = owner(locals);
		const id = text(await request.formData(), "id");
		if (!id || !(await deleteMemoryNote(userId, id))) error(404, "No such note");
		return { deleted: id };
	},
};
