/**
 * Old Open WebUI addresses after an import, against real Postgres. The source is the synthetic fixture
 * (owuiFixture.ts), read from disk exactly as the CLI reads it.
 *
 * What these pin: the import maps every chat id to its conversation per owner, a rerun maps chats an
 * earlier import wrote; `/c/<chat id>` resolves only among the asker's own rows and only to a
 * conversation they still have; `/s/<share id>` resolves for anyone, but only to a live link the import
 * wrote, never to a link Alpha made itself.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectId } from "bson";
import { and, eq } from "drizzle-orm";
import { collections } from "$lib/chat/server/database";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { shadowUserId } from "$lib/chat/server/auth";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";
import { newShareToken, shareConversation } from "$lib/chat/server/share/sharedConversations";
import { runImport } from "../importer";
import { readOpenWebUiSqlite } from "../readSqlite";
import { importIds } from "../idMap";
import { importedConversationId, importedShareId } from "../oldLinks";
import { buildFixture, FIXTURE_SHARE } from "./owuiFixture";

let dir: string;
let dbPath: string;

beforeEach(async () => {
	await cleanupTestData();
	dir = mkdtempSync(join(tmpdir(), "owui-old-links-"));
	dbPath = join(dir, "webui.db");
	buildFixture(dbPath).close();
});
afterEach(async () => {
	rmSync(dir, { recursive: true, force: true });
	await cleanupTestData();
});

const run = () => runImport(readOpenWebUiSqlite(dbPath), { model: "fixture-model", oauthProvider: "oidc" });
async function shadowOf(email: string): Promise<string> {
	const [row] = await getDb().select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email));
	return shadowUserId(row.id);
}
async function conversationOf(owner: string, chatId: string): Promise<string | undefined> {
	return (await collections.conversations.findOne({ userId: new ObjectId(owner), syncClientId: chatId }))?._id.toString();
}

describe.sequential("Open WebUI old links", () => {
	it("maps each imported chat to its conversation for its own owner only", async () => {
		await run();
		const alice = await shadowOf("alice@example.org");
		const bob = await shadowOf("bob@example.org");
		const chats = await importIds("chat", alice);
		expect([...chats.keys()].sort()).toEqual(["chat-a1", "chat-a2", "chat-a3"]);
		expect(chats.get("chat-a1")).toBe(await conversationOf(alice, "chat-a1"));
		expect([...(await importIds("chat", bob)).keys()]).toEqual(["chat-b1"]);
	});

	it("/c resolves a chat id among the asker's own rows, and to null for anyone else's or an unknown id", async () => {
		await run();
		const alice = await shadowOf("alice@example.org");
		const bob = await shadowOf("bob@example.org");
		expect(await importedConversationId(alice, "chat-a1")).toBe(await conversationOf(alice, "chat-a1"));
		expect(await importedConversationId(bob, "chat-a1")).toBeNull();
		expect(await importedConversationId(alice, "chat-b1")).toBeNull();
		expect(await importedConversationId(alice, "no-such-chat")).toBeNull();
		expect(await importedConversationId(alice, "")).toBeNull();
	});

	it("/c resolves to null once the person deleted the conversation in Alpha", async () => {
		await run();
		const alice = await shadowOf("alice@example.org");
		const id = await conversationOf(alice, "chat-a3");
		await getDb().delete(schema.conversations).where(and(eq(schema.conversations.id, id!), eq(schema.conversations.userId, alice)));
		expect(await importedConversationId(alice, "chat-a3")).toBeNull();
	});

	it("a rerun maps chats an earlier import wrote before chats were mapped", async () => {
		await run();
		const alice = await shadowOf("alice@example.org");
		await getDb()
			.delete(schema.openWebUiImportIds)
			.where(and(eq(schema.openWebUiImportIds.kind, "chat"), eq(schema.openWebUiImportIds.userId, alice)));
		expect(await importedConversationId(alice, "chat-a1")).toBeNull();
		await run();
		expect(await importedConversationId(alice, "chat-a1")).toBe(await conversationOf(alice, "chat-a1"));
	});

	it("/s resolves an imported share for anyone, and to null for a withdrawn link or a token nobody issued", async () => {
		await run();
		expect(await importedShareId(FIXTURE_SHARE.id)).toBe(FIXTURE_SHARE.id);
		expect(await importedShareId(newShareToken())).toBeNull();
		expect(await importedShareId("not a token")).toBeNull();
		await getDb().delete(schema.sharedConversations).where(eq(schema.sharedConversations.id, FIXTURE_SHARE.id));
		expect(await importedShareId(FIXTURE_SHARE.id)).toBeNull();
	});

	it("/s never resolves a share link Alpha made itself, which the import did not write", async () => {
		await run();
		const bob = await shadowOf("bob@example.org");
		const id = await conversationOf(bob, "chat-b1");
		const conversation = await collections.conversations.findOne({ _id: new ObjectId(id!) });
		const link = await shareConversation(bob, { ...conversation!, title: "t", model: "fixture-model" }, undefined);
		expect(await importedShareId(link.id)).toBeNull();
	});
});
