/**
 * The expectations the Open WebUI import check holds a real container to.
 */
import { describe, expect, it } from "vitest";
import { toOpenWebUiChat } from "../../src/lib/chat/shared/openWebUiImport/chatFile";
import { branchedConversation } from "../../src/lib/chat/server/openWebUiImport/__tests__/alphaFixture";
import { expectedLists, importMismatches, listMismatches, toImportBody, treeMismatches } from "./openWebUiImportCheck";

const file = [
	toOpenWebUiChat(branchedConversation({ title: "Plain" })),
	toOpenWebUiChat(branchedConversation({ title: "Pinned", pinned: true })),
	toOpenWebUiChat(branchedConversation({ title: "Archived", archived: true })),
	toOpenWebUiChat(branchedConversation({ title: "Both", pinned: true, archived: true })),
];

const asImported = (entries = file) =>
	entries.map((e) => ({
		id: e.id,
		title: e.title,
		pinned: e.pinned,
		archived: e.archived,
		chat: { history: { messages: e.chat.history.messages } },
	}));

describe("Open WebUI import check", () => {
	it("sends ChatImportForm's fields only, as Open WebUI's own import screen does", () => {
		const body = toImportBody(file);
		expect(body.chats).toHaveLength(4);
		expect(Object.keys(body.chats[1]).sort()).toEqual(
			["archived", "chat", "created_at", "folder_id", "meta", "pinned", "updated_at", "variables"].sort()
		);
		expect(body.chats[1]).toMatchObject({ pinned: true, archived: false, chat: { title: "Pinned" } });
	});

	it("expects /list without pinned or archived, /pinned without archived, /archived with every archived chat", () => {
		expect(expectedLists(file)).toEqual({
			list: ["Plain"],
			listWithPinned: ["Pinned", "Plain"],
			pinned: ["Pinned"],
			archived: ["Archived", "Both"],
		});
	});

	it("passes only when every list matches exactly, and names the list that does not", () => {
		const want = expectedLists(file);
		const exact = {
			list: [{ title: "Plain" }],
			listWithPinned: [{ title: "Plain" }, { title: "Pinned" }],
			pinned: [{ title: "Pinned" }],
			archived: [{ title: "Both" }, { title: "Archived" }],
		};
		expect(listMismatches(want, exact)).toEqual([]);
		const extra = { ...exact, list: [{ title: "Plain" }, { title: "Pinned" }] };
		expect(listMismatches(want, extra)).toEqual([expect.stringContaining("/api/v1/chats/list:")]);
		expect(listMismatches(want, { ...exact, archived: [] })).toHaveLength(1);
	});

	it("fails the import when a chat, a pin, an archive flag or a message goes missing", () => {
		expect(importMismatches(file, asImported())).toEqual([]);
		const dropped = asImported().slice(1);
		expect(importMismatches(file, dropped)).toEqual(
			expect.arrayContaining([expect.stringContaining('"Plain" missing')])
		);
		const unpinned = asImported().map((c) => (c.title === "Pinned" ? { ...c, pinned: null } : c));
		expect(importMismatches(file, unpinned)).toEqual([expect.stringContaining('"Pinned": pinned')]);
		const unarchived = asImported().map((c) => (c.title === "Archived" ? { ...c, archived: false } : c));
		expect(importMismatches(file, unarchived)).toEqual([expect.stringContaining('"Archived": archived')]);
		const flat = asImported().map((c) => (c.title === "Both" ? { ...c, chat: { history: { messages: {} } } } : c));
		expect(importMismatches(file, flat)).toEqual([expect.stringContaining('"Both": 0 messages')]);
	});

	it("fails a stored chat whose tree lost a branch, moved a message, reordered children, changed text or opens another branch", () => {
		const entry = file[0];
		const stored = () => ({ title: entry.title, chat: { history: structuredClone(entry.chat.history) } });
		expect(treeMismatches(entry, stored())).toEqual([]);
		const fork = Object.values(entry.chat.history.messages).find((m) => m.childrenIds.length > 1);
		expect(fork, "the fixture has a branch point").toBeDefined();
		const [first, second] = fork!.childrenIds;

		const lostBranch = stored();
		delete lostBranch.chat.history.messages[second];
		lostBranch.chat.history.messages[fork!.id].childrenIds = [first];
		expect(treeMismatches(entry, lostBranch)).toEqual(
			expect.arrayContaining([expect.stringContaining(`message ${second} missing`)])
		);

		const reordered = stored();
		reordered.chat.history.messages[fork!.id].childrenIds = [...fork!.childrenIds].reverse();
		expect(treeMismatches(entry, reordered)).toEqual([expect.stringContaining(`message ${fork!.id} children`)]);

		const moved = stored();
		moved.chat.history.messages[second].parentId = null;
		expect(treeMismatches(entry, moved)).toEqual([expect.stringContaining(`message ${second} parent`)]);

		const edited = stored();
		edited.chat.history.messages[first].content += " (edited)";
		expect(treeMismatches(entry, edited)).toEqual([expect.stringContaining(`message ${first} text changed`)]);

		const otherBranch = stored();
		otherBranch.chat.history.currentId = first;
		expect(treeMismatches(entry, otherBranch)).toEqual([expect.stringContaining("current branch ends at")]);
	});
});
