/**
 * Chat folders against real Postgres: the folder routes (list, create, rename, move, delete), the
 * conversation PATCH that puts a chat in a folder, and the sidebar list that shows a folder's chats.
 * Forget everything's half is in wipeUserData.spec.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import superjson from "superjson";
import { eq } from "drizzle-orm";
import { collections } from "$lib/chat/server/database";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { createFolder, FOLDER_DEPTH_MAX, listFolders } from "$lib/chat/server/db/conversationFolders";
import { getLayoutConversations } from "$lib/chat/server/layoutData";
import {
	cleanupTestData,
	createTestConversation,
	createTestLocals,
	createTestUser,
} from "$lib/chat/server/api/__tests__/testHelpers";
import { PATCH as patchConversation } from "../../../../../routes/chat/api/v2/conversations/[id]/+server";
import { GET as listRoute, POST as createRoute } from "../../../../../routes/chat/api/v2/folders/+server";
import {
	DELETE as deleteRoute,
	PATCH as patchRoute,
} from "../../../../../routes/chat/api/v2/folders/[id]/+server";
import { handleResponse } from "$lib/chat/APIClient";

afterEach(cleanupTestData);

const jsonRequest = (method: string, body?: unknown) =>
	new Request("http://localhost", {
		method,
		...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
	});

/** The response's status, or the status SvelteKit's error() threw. */
async function statusOf(run: Promise<Response> | Response): Promise<number> {
	try {
		return (await run).status;
	} catch (e) {
		return (e as { status?: number }).status ?? -1;
	}
}

/** The message SvelteKit's error() threw, or null when the call answered. */
async function refusalOf(run: Promise<Response> | Response): Promise<string | null> {
	try {
		await run;
		return null;
	} catch (e) {
		return (e as { body?: { message?: string } }).body?.message ?? null;
	}
}

const parse = async (res: Response) => superjson.parse(await res.text()) as Record<string, unknown>;

async function create(locals: App.Locals, name: unknown, parentId?: string | null) {
	return createRoute({ locals, request: jsonRequest("POST", { name, ...(parentId !== undefined && { parentId }) }) } as never);
}
async function createId(locals: App.Locals, name: string, parentId?: string | null): Promise<string> {
	const res = await create(locals, name, parentId);
	expect(res.status).toBe(201);
	return ((await parse(res)).folder as { id: string }).id;
}
const patchFolder = (locals: App.Locals, id: string, body: unknown) =>
	patchRoute({ locals, params: { id }, request: jsonRequest("PATCH", body) } as never);
const deleteFolder = (locals: App.Locals, id: string) => deleteRoute({ locals, params: { id } } as never);
const moveChat = (locals: App.Locals, id: string, folderId: string | null) =>
	patchConversation({ locals, params: { id }, request: jsonRequest("PATCH", { folderId }) } as never);

describe.sequential("chat folders", () => {
	it("creates a folder and one nested in it, lists both by name with their parent, and trims and bounds names", async () => {
		const { locals } = await createTestUser();
		const parent = await createId(locals, "  Work ");
		const child = await createId(locals, "Grants", parent);

		// The sidebar reads the route through the APIClient's handleResponse, which superjson-parses it.
		const res = await listRoute({ locals } as never);
		expect(handleResponse({ data: await res.text(), error: null, status: res.status } as never)).toEqual({
			folders: [
				{ id: child, parentId: parent, name: "Grants" },
				{ id: parent, parentId: null, name: "Work" },
			],
		});
		expect(await statusOf(create(locals, "   "))).toBe(400);
		expect(await statusOf(create(locals, "x".repeat(101)))).toBe(400);
		expect(await statusOf(create(locals, 7))).toBe(400);
	});

	it("renames a folder and moves it, with its subfolders, to the top or inside another folder", async () => {
		const { locals } = await createTestUser();
		const userId = locals.user!._id.toString();
		const a = await createId(locals, "A");
		const b = await createId(locals, "B");
		const c = await createId(locals, "C", a);

		const renamed = await patchFolder(locals, a, { name: "Alpha" });
		expect((await parse(renamed)).folder).toEqual({ id: a, parentId: null, name: "Alpha" });

		await patchFolder(locals, a, { parentId: b });
		await patchFolder(locals, c, { parentId: null });
		expect(await listFolders(userId, null)).toEqual([
			{ id: a, parentId: b, name: "Alpha" },
			{ id: b, parentId: null, name: "B" },
			{ id: c, parentId: null, name: "C" },
		]);
	});

	it("refuses a move into the folder itself or a folder under it, and nesting past the depth limit, leaving the tree as it was", async () => {
		const { locals } = await createTestUser();
		const userId = locals.user!._id.toString();
		const top = await createId(locals, "Top");
		const mid = await createId(locals, "Mid", top);
		const low = await createId(locals, "Low", mid);

		expect(await refusalOf(patchFolder(locals, top, { parentId: top }))).toMatch(/inside itself/);
		expect(await refusalOf(patchFolder(locals, top, { parentId: low }))).toMatch(/inside itself/);
		expect((await listFolders(userId, null)).find((f) => f.id === top)?.parentId).toBeNull();

		// A chain FOLDER_DEPTH_MAX deep takes no further folder, by create or by move.
		let deepest = low;
		for (let depth = 4; depth <= FOLDER_DEPTH_MAX; depth++) deepest = await createId(locals, `L${depth}`, deepest);
		expect(await statusOf(create(locals, "Too deep", deepest))).toBe(400);
		const loose = await createId(locals, "Loose");
		expect(await statusOf(patchFolder(locals, loose, { parentId: deepest }))).toBe(400);
		// Moving a two-level branch under a folder one level short of the limit is refused too.
		const branch = await createId(locals, "Branch");
		await createId(locals, "Leaf", branch);
		const parentOfDeepest = (await listFolders(userId, null)).find((f) => f.id === deepest)!.parentId!;
		expect(await statusOf(patchFolder(locals, branch, { parentId: parentOfDeepest }))).toBe(400);
	});

	it("deleting a folder deletes the folders under it and no chat: its chats and theirs go back to the plain list, in place", async () => {
		const { locals } = await createTestUser();
		const userId = locals.user!._id.toString();
		const parent = await createId(locals, "Parent");
		const child = await createId(locals, "Child", parent);
		const other = await createId(locals, "Other");
		const inParent = await createTestConversation(locals, { title: "in parent", updatedAt: new Date("2026-03-01") });
		const inChild = await createTestConversation(locals, { title: "in child", updatedAt: new Date("2026-02-01") });
		const inOther = await createTestConversation(locals, { title: "in other" });
		await createTestConversation(locals, { title: "loose", updatedAt: new Date("2026-01-01") });
		expect((await moveChat(locals, inParent._id.toString(), parent)).status).toBe(200);
		expect((await moveChat(locals, inChild._id.toString(), child)).status).toBe(200);
		expect((await moveChat(locals, inOther._id.toString(), other)).status).toBe(200);

		// A chat in a folder is listed under the folder, and out of the plain list.
		const inFolder = await getLayoutConversations(locals, 0, null, "active", undefined, undefined, parent);
		expect(inFolder.conversations.map((c) => c.title)).toEqual(["in parent"]);
		expect(inFolder.conversations[0].folderId).toBe(parent);
		const plainBefore = await getLayoutConversations(locals);
		expect(plainBefore.conversations.map((c) => c.title)).toEqual(["loose"]);

		const res = await deleteFolder(locals, parent);
		expect(await parse(res)).toEqual({ success: true, folders: 2, conversations: 2 });
		expect(await listFolders(userId, null)).toEqual([{ id: other, parentId: null, name: "Other" }]);

		const plainAfter = await getLayoutConversations(locals);
		expect(plainAfter.conversations.map((c) => c.title)).toEqual(["in parent", "in child", "loose"]);
		for (const id of [inParent._id, inChild._id]) {
			const stored = await collections.conversations.findOne({ _id: id });
			expect(stored?.folderId).toBeUndefined();
		}
		// Leaving a folder never moves a chat in the list.
		expect((await collections.conversations.findOne({ _id: inParent._id }))?.updatedAt).toEqual(inParent.updatedAt);
		expect((await collections.conversations.findOne({ _id: inOther._id }))?.folderId).toBe(other);
	});

	it("takes a chat out of its folder with null, back into the plain list", async () => {
		const { locals } = await createTestUser();
		const folder = await createId(locals, "F");
		const chat = await createTestConversation(locals, { title: "chat" });
		await moveChat(locals, chat._id.toString(), folder);
		expect((await getLayoutConversations(locals)).conversations).toEqual([]);

		expect((await moveChat(locals, chat._id.toString(), null)).status).toBe(200);
		expect((await getLayoutConversations(locals)).conversations.map((c) => c.title)).toEqual(["chat"]);
		expect((await collections.conversations.findOne({ _id: chat._id }))?.folderId).toBeUndefined();
	});

	it("refuses another person's folder everywhere, and a guest's every write, leaving both untouched", async () => {
		const me = await createTestUser();
		const them = await createTestUser();
		const theirFolder = await createId(them.locals, "Theirs");
		const theirId = them.locals.user!._id.toString();
		const mine = await createTestConversation(me.locals);

		expect(await statusOf(moveChat(me.locals, mine._id.toString(), theirFolder))).toBe(404);
		expect((await collections.conversations.findOne({ _id: mine._id }))?.folderId).toBeUndefined();
		expect(await statusOf(create(me.locals, "Inside theirs", theirFolder))).toBe(404);
		expect(await statusOf(patchFolder(me.locals, theirFolder, { name: "Mine now" }))).toBe(404);
		const myFolder = await createId(me.locals, "Mine");
		expect(await statusOf(patchFolder(me.locals, myFolder, { parentId: theirFolder }))).toBe(404);
		expect(await statusOf(deleteFolder(me.locals, theirFolder))).toBe(404);
		// Their chat cannot be put in my folder either.
		const theirChat = await createTestConversation(them.locals);
		expect(await statusOf(moveChat(me.locals, theirChat._id.toString(), myFolder))).toBe(404);
		expect(await listFolders(theirId, null)).toEqual([{ id: theirFolder, parentId: null, name: "Theirs" }]);
		// A folder id that is not the caller's lists none of the caller's chats.
		await moveChat(them.locals, theirChat._id.toString(), theirFolder);
		const peek = await getLayoutConversations(me.locals, 0, null, "active", undefined, undefined, theirFolder);
		expect(peek.conversations).toEqual([]);

		const guest = createTestLocals({ sessionId: "guest-folders" });
		const guestChat = await createTestConversation(guest);
		expect(await refusalOf(create(guest, "Mine"))).toBe("Sign in to use folders.");
		expect(await statusOf(create(guest, "Mine"))).toBe(403);
		expect(await statusOf(patchFolder(guest, theirFolder, { name: "x" }))).toBe(403);
		expect(await statusOf(deleteFolder(guest, theirFolder))).toBe(403);
		expect(await statusOf(moveChat(guest, guestChat._id.toString(), theirFolder))).toBe(403);
		const guestList = await listRoute({ locals: guest } as never);
		expect(await parse(guestList)).toEqual({ folders: [] });
		const rows = await getDb()
			.select({ id: schema.conversationFolders.id })
			.from(schema.conversationFolders)
			.where(eq(schema.conversationFolders.userId, theirId));
		expect(rows).toHaveLength(1);
	});

	it("keeps a workspace's folders apart from Personal ones, files a chat only into its own workspace's folder, and drops them with the workspace", async () => {
		const { locals } = await createTestUser();
		const userId = locals.user!._id.toString();
		const orgId = `test-folders-org-${crypto.randomUUID()}`;
		await getDb().insert(schema.organization).values({ id: orgId, name: "Team", slug: orgId, createdAt: new Date() });
		const personal = await createFolder(userId, null, "Personal notes");
		const team = await createFolder(userId, orgId, "Team notes");
		expect(await listFolders(userId, null)).toEqual([{ id: personal.id, parentId: null, name: "Personal notes" }]);
		expect(await listFolders(userId, orgId)).toEqual([{ id: team.id, parentId: null, name: "Team notes" }]);
		// A Personal folder is not there to nest in from the workspace.
		await expect(createFolder(userId, orgId, "Nested", personal.id)).rejects.toMatchObject({ status: 404 });

		const personalChat = await createTestConversation(locals, { title: "personal chat" });
		const teamChat = await createTestConversation(locals, { title: "team chat" });
		await collections.conversations.updateOne({ _id: teamChat._id }, { $set: { organizationId: orgId } });
		expect(await refusalOf(moveChat(locals, personalChat._id.toString(), team.id))).toBe(
			"A chat can go only into a folder of its own workspace"
		);
		expect(await statusOf(moveChat(locals, teamChat._id.toString(), personal.id))).toBe(400);
		expect((await moveChat(locals, teamChat._id.toString(), team.id)).status).toBe(200);
		expect((await getLayoutConversations(locals)).conversations.map((c) => c.title)).toEqual(["personal chat"]);

		// Deleting the workspace deletes its folders, and the chat in one is back in the plain list.
		await getDb().delete(schema.organization).where(eq(schema.organization.id, orgId));
		expect(await listFolders(userId, orgId)).toEqual([]);
		expect((await getLayoutConversations(locals)).conversations.map((c) => c.title).sort()).toEqual([
			"personal chat",
			"team chat",
		]);
	});
});
