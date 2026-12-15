/**
 * Folders, memories, notes and share links from an Open WebUI install, against real Postgres. The source is
 * the synthetic fixture (owuiFixture.ts), read from disk exactly as the CLI reads it.
 *
 * What these pin: each kind lands where a person made in Alpha would find it, the parity report counts it,
 * `open_webui_import_ids` records what each source id became (the person's Open WebUI user id included),
 * and a rerun writes none of them twice while a chat given a new turn at the source gains it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId } from "bson";
import { eq } from "drizzle-orm";
import { collections } from "$lib/chat/server/database";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { shadowUserId } from "$lib/chat/server/auth";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";
import { listFolders } from "$lib/chat/server/db/conversationFolders";
import { listMemoryNotes } from "$lib/chat/server/db/memoryNotes";
import { readSharedSnapshot } from "$lib/chat/server/share/sharedConversations";
import { runImport } from "../importer";
import { readOpenWebUiSqlite } from "../readSqlite";
import { formatReport, reportParity, type ImportReport } from "../report";
import type { FileDeps } from "../files";
import { importIds, openWebUiUserIdOf } from "../idMap";
import { foldersInOrder, memoryTitle, noteMarkdown, notePath } from "../personal";
import { buildFixture, FIXTURE_FOLDERS, FIXTURE_NOTES, FIXTURE_SHARE } from "./owuiFixture";

let dir: string;
let dbPath: string;

beforeEach(async () => {
	await cleanupTestData();
	dir = mkdtempSync(join(tmpdir(), "owui-personal-"));
	dbPath = join(dir, "webui.db");
	buildFixture(dbPath).close();
});
afterEach(async () => {
	rmSync(dir, { recursive: true, force: true });
	await cleanupTestData();
});

/** File dependencies that keep uploads in memory, keyed `<account>:<path>`. */
function memoryFiles() {
	const stored = new Map<string, string>();
	const files: FileDeps = {
		readBytes: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }),
		listStored: async (account) => new Set([...stored.keys()].filter((k) => k.startsWith(`${account}:`)).map((k) => k.slice(account.length + 1))),
		storedPath: (account, path) => `users/${account}/${path}`,
		upload: async (account, path, blob) => {
			stored.set(`${account}:${path}`, await blob.text());
		},
		extractText: async () => null,
	};
	return { files, stored };
}

const run = (files?: FileDeps) => runImport(readOpenWebUiSqlite(dbPath), { model: "fixture-model", oauthProvider: "oidc", files });
const userOf = (r: ImportReport, email: string) => {
	const u = r.users.find((x) => x.email.toLowerCase() === email.toLowerCase());
	if (!u) throw new Error(`no report for ${email}`);
	return u;
};
async function shadowOf(email: string): Promise<string> {
	const [row] = await getDb().select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email));
	return shadowUserId(row.id);
}

describe.sequential("Open WebUI import: folders, memories, notes, shares", () => {
	it("copies each person's folders under their own ids, nested as they were, and a chat lands in its folder", async () => {
		const report = await run();
		const alice = await shadowOf("alice@example.org");
		const folders = await listFolders(alice, null);
		expect(folders).toEqual([
			{ id: "fold-grants", parentId: "fold-projects", name: "Grants" },
			{ id: "fold-projects", parentId: null, name: "Projects" },
		]);
		expect((await listFolders(await shadowOf("bob@example.org"), null)).map((f) => f.name)).toEqual(["Kitchen"]);
		const basics = await collections.conversations.findOne({ userId: new ObjectId(alice), syncClientId: "chat-a1" });
		expect(basics?.folderId).toBe("fold-grants");
		expect(userOf(report, "alice@example.org").folders).toMatchObject({ in: 2, stored: 2, skipped: [] });
		expect(reportParity(report)).toBe(true);
	});

	it("turns each memory into a memory note titled by its first line, recalled when it matches", async () => {
		const report = await run();
		const notes = await listMemoryNotes(await shadowOf("alice@example.org"));
		expect(notes.map((n) => [n.title, n.body, n.everyConversation])).toEqual([
			["Prefers answers in British English.", "Prefers answers in British English.", false],
			["Runs a community kitchen on Saturdays", "Runs a community kitchen on Saturdays\nand keeps a vegan menu.", false],
		]);
		expect(userOf(report, "bob@example.org").memories).toMatchObject({ in: 1, stored: 1, skipped: [] });
		const ghost = report.users.find((u) => u.sourceId === "(no matching user row)");
		expect(ghost?.memories.skipped).toEqual([{ id: "mem-ghost", reason: "the row's user_id matches no user row" }]);
		expect(reportParity(report)).toBe(true);
	});

	it("stores each note as a Markdown file in its owner's files, and without files counts it skipped with the reason", async () => {
		const { files, stored } = memoryFiles();
		const report = await run(files);
		const alice = await shadowOf("alice@example.org");
		expect(stored.get(`${alice}:${notePath(FIXTURE_NOTES[0])}`)).toBe("# Shopping list\n\n- lentils\n- rice\n");
		expect(notePath(FIXTURE_NOTES[0])).toBe("notes/owui-notea1-Shopping list.md");
		expect(userOf(report, "carol@example.org").notes).toMatchObject({ in: 1, stored: 1, skipped: [] });

		await cleanupTestData();
		const without = await run();
		expect(userOf(without, "alice@example.org").notes.skipped).toEqual([
			{ id: "note-a1", reason: "files were not requested on this run (--no-files), and a note is stored as a file" },
		]);
		expect(reportParity(without)).toBe(true);
	});

	it("keeps a share link's token, so the old link's id opens the snapshot taken when it was shared", async () => {
		const report = await run();
		const alice = await shadowOf("alice@example.org");
		const [row] = await getDb().select().from(schema.sharedConversations).where(eq(schema.sharedConversations.id, FIXTURE_SHARE.id));
		const conversation = await collections.conversations.findOne({ userId: new ObjectId(alice), syncClientId: FIXTURE_SHARE.chatId });
		expect(row.conversationId).toBe(conversation?._id.toString());
		expect(row.userId).toBe(alice);
		// An old link gets its whole lifetime from the import, not from the day it was shared.
		expect(Date.now() - row.updatedAt.getTime(), "an imported link arrived part-way to expiry").toBeLessThan(10 * 60_000);
		const snapshot = await readSharedSnapshot(FIXTURE_SHARE.id);
		expect(snapshot?.title).toBe(FIXTURE_SHARE.title);
		expect(snapshot?.turns).toEqual([
			{ from: "user", content: "Hello from the blob" },
			{ from: "assistant", content: "Hello back" },
		]);
		expect(userOf(report, "alice@example.org").shares).toMatchObject({ in: 1, stored: 1, skipped: [] });

		// On a deployment with share links off, the report says the link opens nothing yet, and how to turn it on.
		const off = await runImport(readOpenWebUiSqlite(dbPath), { model: "fixture-model", oauthProvider: "oidc", shareLinksOn: () => false });
		expect(off.shareLinksOff).toBe(true);
		expect(formatReport(off)).toContain("share links: 1 brought across, but share links are off here");
	});

	it("records what each Open WebUI id became, and keeps the person's Open WebUI user id with their account", async () => {
		const { files } = memoryFiles();
		await run(files);
		const alice = await shadowOf("alice@example.org");
		expect(await openWebUiUserIdOf(alice)).toBe("u-alice");
		expect((await collections.users.findOne({ _id: new ObjectId(alice) }))?.openWebUiUserId).toBe("u-alice");
		const memories = await importIds("memory", alice);
		const notes = await listMemoryNotes(alice);
		expect([...memories.keys()].sort()).toEqual(["mem-a1", "mem-a2"]);
		expect(new Set(memories.values())).toEqual(new Set(notes.map((n) => n.id)));
		expect(await importIds("note", alice)).toEqual(new Map([["note-a1", notePath(FIXTURE_NOTES[0])]]));
		expect(await importIds("share", alice)).toEqual(new Map([[FIXTURE_SHARE.id, FIXTURE_SHARE.id]]));
		expect([...(await importIds("folder", alice)).keys()].sort()).toEqual(["fold-grants", "fold-projects"]);
		// Another person's rows are not this person's.
		expect(await importIds("memory", await shadowOf("carol@example.org"))).toEqual(new Map());
	});

	it("a rerun after a new turn in a chat adds that turn, and writes no folder, memory, note or link twice", async () => {
		const { files, stored } = memoryFiles();
		await run(files);
		const alice = await shadowOf("alice@example.org");
		const bob = await shadowOf("bob@example.org");
		const before = await collections.conversations.findOne({ userId: new ObjectId(bob), syncClientId: "chat-b1" });
		const uploads = stored.size;

		const db = new DatabaseSync(dbPath);
		db.prepare(
			"INSERT INTO chat_message (id, chat_id, user_id, role, parent_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
		).run("chat-b1-p3", "chat-b1", "u-bob", "user", "p2", JSON.stringify("What about the chutney?"), 1_760_000_403, 1_760_000_403);
		db.prepare("UPDATE chat SET updated_at = updated_at + 10 WHERE id = 'chat-b1'").run();
		db.close();

		const again = await run(files);
		expect(userOf(again, "bob@example.org").conversations).toMatchObject({ updated: 1 });
		const after = await collections.conversations.findOne({ userId: new ObjectId(bob), syncClientId: "chat-b1" });
		expect(after?.messages.map((m) => m.content)).toEqual([...(before?.messages.map((m) => m.content) ?? []), "What about the chutney?"]);
		expect(await listMemoryNotes(alice)).toHaveLength(2);
		expect(await listFolders(alice, null)).toHaveLength(2);
		expect(stored.size).toBe(uploads);
		expect((await getDb().select().from(schema.sharedConversations)).length).toBe(1);
		for (const k of ["folders", "memories", "notes", "shares"] as const) {
			expect(userOf(again, "alice@example.org")[k].skipped).toEqual([]);
		}
		expect(reportParity(again)).toBe(true);
		expect(formatReport(again)).toContain("folders, memories, notes, shares: 3 in, 3 stored; 4 in, 3 stored; 2 in, 2 stored; 1 in, 1 stored");
	});

	it("a rerun brings a memory, a note and a link edited in Open WebUI up to date, and keeps a memory edited in Alpha too", async () => {
		const { files, stored } = memoryFiles();
		await run(files);
		const alice = await shadowOf("alice@example.org");
		const [first, second] = await listMemoryNotes(alice);
		// The person edits one of the two in Alpha; then both change in Open WebUI.
		await getDb().update(schema.memoryNotes).set({ body: "Prefers answers in Scots." }).where(eq(schema.memoryNotes.id, first.id));
		const db = new DatabaseSync(dbPath);
		db.prepare("UPDATE memory SET content = 'Prefers short answers.' WHERE id = 'mem-a1'").run();
		db.prepare("UPDATE memory SET content = 'Runs a community kitchen on Sundays now.' WHERE id = 'mem-a2'").run();
		db.prepare("UPDATE note SET data = ? WHERE id = 'note-a1'").run(JSON.stringify({ content: { md: "- lentils\n- rice\n- chutney\n" } }));
		db.prepare("UPDATE shared_chat SET title = 'Hello, refreshed' WHERE id = ?").run(FIXTURE_SHARE.id);
		db.close();

		const again = await run(files);
		const memories = userOf(again, "alice@example.org").memories;
		expect(memories).toMatchObject({ in: 2, stored: 2, updated: 1, skipped: [] });
		expect(memories.kept).toEqual([{ id: "mem-a1", reason: "edited in Open WebUI and in Alpha since the first import; Alpha's text is kept" }]);
		const now = await listMemoryNotes(alice);
		expect(now.map((n) => n.body)).toEqual(["Prefers answers in Scots.", "Runs a community kitchen on Sundays now."]);
		expect(now[1].id).toBe(second.id);
		expect(stored.get(`${alice}:${notePath(FIXTURE_NOTES[0])}`)).toBe("# Shopping list\n\n- lentils\n- rice\n- chutney\n");
		expect(userOf(again, "alice@example.org").notes).toMatchObject({ stored: 1, updated: 1 });
		expect((await readSharedSnapshot(FIXTURE_SHARE.id))?.title).toBe("Hello, refreshed");
		expect(userOf(again, "alice@example.org").shares).toMatchObject({ stored: 1, updated: 1 });
		expect(formatReport(again)).toContain("kept Alpha's memory mem-a1: edited in Open WebUI and in Alpha since the first import");
		expect(reportParity(again)).toBe(true);

		// A third run with nothing changed updates nothing.
		const third = await run(files);
		for (const k of ["memories", "notes", "shares"] as const) expect(userOf(third, "alice@example.org")[k].updated).toBe(0);
	});

	it("a rerun never brings back a folder or memory deleted, or a link revoked, in Alpha", async () => {
		await run();
		const alice = await shadowOf("alice@example.org");
		await getDb().delete(schema.conversationFolders).where(eq(schema.conversationFolders.userId, alice));
		await getDb().delete(schema.memoryNotes).where(eq(schema.memoryNotes.userId, alice));
		await getDb().delete(schema.sharedConversations).where(eq(schema.sharedConversations.id, FIXTURE_SHARE.id));
		const db = new DatabaseSync(dbPath);
		db.prepare("UPDATE memory SET content = 'Prefers short answers.' WHERE id = 'mem-a1'").run();
		db.prepare("UPDATE shared_chat SET title = 'Hello, refreshed' WHERE id = ?").run(FIXTURE_SHARE.id);
		db.close();
		const again = await run();
		expect(await listMemoryNotes(alice)).toEqual([]);
		expect(await listFolders(alice, null)).toEqual([]);
		expect(userOf(again, "alice@example.org").folders.kept).toEqual([
			{ id: "fold-projects", reason: "deleted in Alpha after it was imported" },
			{ id: "fold-grants", reason: "deleted in Alpha after it was imported" },
		]);
		expect(await readSharedSnapshot(FIXTURE_SHARE.id)).toBeNull();
		expect(userOf(again, "alice@example.org").memories.kept.map((k) => k.id)).toEqual(["mem-a1"]);
		expect(userOf(again, "alice@example.org").shares.kept.map((k) => k.id)).toEqual([FIXTURE_SHARE.id]);
		expect(reportParity(again)).toBe(true);
	});

	it("a rerun never opens a link again once it has expired, though the daily cleanup has not deleted it yet", async () => {
		await run();
		const link = eq(schema.sharedConversations.id, FIXTURE_SHARE.id);
		const longAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
		await getDb().update(schema.sharedConversations).set({ updatedAt: longAgo }).where(link);
		const db = new DatabaseSync(dbPath);
		db.prepare("UPDATE shared_chat SET title = 'Hello, refreshed' WHERE id = ?").run(FIXTURE_SHARE.id);
		db.close();
		const again = await run();
		expect(await readSharedSnapshot(FIXTURE_SHARE.id)).toBeNull();
		const [row] = await getDb().select().from(schema.sharedConversations).where(link);
		expect(row.updatedAt).toEqual(longAgo);
		expect(userOf(again, "alice@example.org").shares.kept).toEqual([
			{ id: FIXTURE_SHARE.id, reason: "refreshed in Open WebUI since the first import, and expired in Alpha; not opened again" },
		]);
		expect(reportParity(again)).toBe(true);
	});

	it("orders folders parents first, and breaks a loop rather than spinning", () => {
		const ordered = foldersInOrder(FIXTURE_FOLDERS.map((f) => ({ ...f, createdAt: f.at })));
		expect(ordered.map((f) => f.id)).toEqual(["fold-projects", "fold-grants", "fold-bob"]);
		const loop = foldersInOrder([
			{ id: "a", parentId: "b", userId: "u", name: "A", createdAt: null },
			{ id: "b", parentId: "a", userId: "u", name: "B", createdAt: null },
		]);
		expect(loop.map((f) => f.id).sort()).toEqual(["a", "b"]);
	});

	it("a long memory's title is cut at a word, and a note with no title is its Markdown alone", () => {
		const title = memoryTitle(`${"word ".repeat(40)}end`);
		expect(title.length).toBeLessThanOrEqual(120);
		expect(title.endsWith("word…")).toBe(true);
		expect(noteMarkdown({ title: " ", markdown: "body" })).toBe("body");
	});
});
