import { describe, expect, it, vi } from "vitest";
import type { PastChat } from "../db/pastChats";
import { pastChatBrowseKit } from "./pastChatBrowse";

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

function kitFor(userId: string) {
	const read = vi.fn(async (owner: string) => HISTORY[owner] ?? []);
	return { kit: pastChatBrowseKit({ userId, currentConversationId: "now" }, { read }), read };
}

const call = (name: string, args: object) => ({ id: "c1", name, arguments: JSON.stringify(args) });

describe("past-chat browse tools never return another person's chat", () => {
	it("read_chat_window with another account's chat id finds nothing and reads only the owner's history", async () => {
		const { kit, read } = kitFor("alice");
		const r = await kit.run(call("read_chat_window", { chat_id: "bob-secret" }));
		expect(r.content).toContain("No earlier chat of theirs has that id");
		expect(r.content).not.toContain("diagnosis");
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
});

describe("list_chats and read_chat_window answer what keyword search cannot", () => {
	const long = chat(
		"kitchen",
		"Kitchen",
		"2026-11-20",
		Array.from({ length: 36 }, (_, i) => (i === 30 ? "We switched to oak butcher block." : `message ${i + 1}`))
	);
	const kit = pastChatBrowseKit({ userId: "alice" }, { read: async () => [long, ...HISTORY.alice] });

	it("list_chats filters by date and gives each chat's weekday and message count", async () => {
		const r = await kit.run(call("list_chats", { since: "2026-11-30", until: "2026-12-01" }));
		expect(r.content).toContain("alice-trip · Tuesday 2026-12-01 · Trip to Porto · 2 messages");
		expect(r.content).not.toContain("kitchen");
	});

	it("read_chat_window with no range reads the last 20 messages, where a late revision sits", async () => {
		const r = await kit.run(call("read_chat_window", { chat_id: "kitchen" }));
		expect(r.content).toContain("messages 17-36 of 36");
		expect(r.content).toContain("#31 You wrote: We switched to oak butcher block.");
	});

	it("a range past the end is clamped to the chat", async () => {
		const r = await kit.run(call("read_chat_window", { chat_id: "kitchen", from_message: 30, to_message: 90 }));
		expect(r.content).toContain("messages 30-36 of 36");
	});
});
