import { describe, expect, it, vi } from "vitest";
import type { PastChat } from "../db/pastChats";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

const { nativeToolKit } = await import("../textGeneration/nativeTools");

const chat = (id: string, title: string, day: string, texts: string[]): PastChat => ({
	id,
	title,
	updatedAt: new Date(`${day}T12:00:00Z`),
	messages: texts.map((content, i) => ({ from: i % 2 ? "assistant" : "user", content })),
});

// Two accounts. The read seam returns only the asking owner's chats, as readPastChats scopes by user_id.
const HISTORY: Record<string, PastChat[]> = {
	alice: [chat("alice-trip", "Trip to Porto", "2026-12-01", ["Flight lands 14:20.", "Noted."])],
	bob: [chat("bob-secret", "Bob's medical notes", "2026-12-02", ["My diagnosis is private.", "Understood."])],
};

function kitFor(userId: string, history: Record<string, PastChat[]> = HISTORY, visitorSourceCount = 0) {
	const read = vi.fn(async (owner: string) => history[owner] ?? []);
	const kit = nativeToolKit({
		locals: undefined,
		web: false,
		visitorSourceCount,
		pastChats: { userId, currentConversationId: "now" },
		engines: { web: vi.fn() as never, catalog: vi.fn() as never, pastChatsRead: read },
	});
	return { kit, read };
}

const call = (name: string, args: object) => ({ id: "c1", name, arguments: JSON.stringify(args) });

describe("past-chat browse tools never return another person's chat", () => {
	it("read_chat_window with another account's chat id finds nothing and reads only the owner's history", async () => {
		const { kit, read } = kitFor("alice");
		const r = await kit.run(call("read_chat_window", { chat_id: "bob-secret" }));
		expect(r.content).toContain("No earlier chat of theirs has that id");
		expect(r.content).not.toContain("diagnosis");
		expect(r.rag).toBeUndefined();
		expect(read).toHaveBeenCalledWith("alice", "now");
		expect(read).not.toHaveBeenCalledWith("bob", expect.anything());
	});

	it("list_chats names only the owner's chats", async () => {
		const { kit } = kitFor("alice");
		const r = await kit.run(call("list_chats", {}));
		expect(r.content).toContain("alice-trip");
		expect(r.content).not.toContain("bob-secret");
		expect(r.content).not.toContain("medical");
	});

	it("a conversation link from a search result reads the owner's own chat", async () => {
		const { kit } = kitFor("alice");
		const r = await kit.run(call("read_chat_window", { chat_id: "/chat/conversation/alice-trip" }));
		expect(r.content).toContain("#1 You wrote: Flight lands 14:20.");
	});

	it("reads the owner's chats once per turn, however many calls the model makes", async () => {
		const { kit, read } = kitFor("alice");
		await kit.run(call("list_chats", {}));
		await kit.run(call("read_chat_window", { chat_id: "alice-trip" }));
		expect(read).toHaveBeenCalledTimes(1);
	});
});

describe("list_chats and read_chat_window answer what keyword search cannot", () => {
	const long = chat(
		"kitchen",
		"Kitchen",
		"2026-11-20",
		Array.from({ length: 36 }, (_, i) => (i === 30 ? "We switched to oak butcher block." : `message ${i + 1}`))
	);
	const history = { alice: [long, ...HISTORY.alice] };

	it("list_chats filters by date and gives each chat's weekday and message count", async () => {
		const { kit } = kitFor("alice", history);
		const r = await kit.run(call("list_chats", { since: "2026-11-30", until: "2026-12-01" }));
		expect(r.content).toContain("alice-trip · Tuesday 2026-12-01 · Trip to Porto · 2 messages");
		expect(r.content).not.toContain("kitchen");
	});

	it("read_chat_window with no range reads the last 20 messages, where a late revision sits", async () => {
		const { kit } = kitFor("alice", history);
		const r = await kit.run(call("read_chat_window", { chat_id: "kitchen" }));
		expect(r.content).toContain("messages 17-36 of 36");
		expect(r.content).toContain("#31 You wrote: We switched to oak butcher block.");
	});

	it("a range past the end is clamped to the chat", async () => {
		const { kit } = kitFor("alice", history);
		const r = await kit.run(call("read_chat_window", { chat_id: "kitchen", from_message: 30, to_message: 90 }));
		expect(r.content).toContain("messages 30-36 of 36");
	});
});

describe("a read window is a source the answer can cite", () => {
	it("is numbered after the person's own sources, stamped as a past chat, and counts as document retrieval", async () => {
		const { kit } = kitFor("alice", HISTORY, 2);
		const r = await kit.run(call("read_chat_window", { chat_id: "alice-trip" }));
		expect(r.content.startsWith("[3] ")).toBe(true);
		expect(r.content).toContain("[3]");
		expect(r.rag?.sources).toEqual([
			expect.objectContaining({ n: 3, title: "Trip to Porto", engine: "PastChat", url: expect.stringContaining("/conversation/alice-trip") }),
		]);
		expect(kit.grounding().sources.map((s) => s.n)).toEqual([3]);
		expect(kit.retrievalOf?.([call("read_chat_window", {})])).toBe("documents");
	});

	it("list_chats adds no source: a list of titles is not evidence for an answer", async () => {
		const { kit } = kitFor("alice");
		const r = await kit.run(call("list_chats", {}));
		expect(r.rag).toBeUndefined();
		expect(kit.grounding().sources).toEqual([]);
	});
});
