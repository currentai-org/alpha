import { describe, expect, it } from "vitest";
import { convertChat, convertChatParts, MAX_IMPORTED_MESSAGES } from "../convert";
import { readClaudeExport } from "../readClaudeExport";
import type { SourceChat } from "../readSqlite";

/** A Claude export of one conversation: messages with no parent pointers, so each follows the one before it. */
const claudeChain = (n: number) =>
	JSON.stringify([
		{
			uuid: "conv-1",
			name: "a long chat",
			created_at: "2026-12-01T00:00:00Z",
			chat_messages: Array.from({ length: n }, (_, i) => ({ uuid: `m${i}`, sender: i % 2 ? "assistant" : "human", text: "a" })),
		},
	]);

const chatOf = (text: string): SourceChat => {
	const [chat] = readClaudeExport(text, { email: "a@example.org" }).chats;
	return chat;
};

describe("a long imported chat", () => {
	it("is refused as one conversation when it has more messages than one can hold, naming the limit", () => {
		// About 90,000 one-letter messages fit in the 4.5 MB upload limit.
		const text = claudeChain(90_000);
		expect(text.length).toBeLessThan(4_500_000);
		const outcome = convertChat(chatOf(text), undefined);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toContain(String(MAX_IMPORTED_MESSAGES));
	});

	it("arrives as consecutive parts of at most the limit, every message once, each part within the ancestor bound", () => {
		// Several times the cap. Each part is dropped before the next is built, as the importer does.
		const n = MAX_IMPORTED_MESSAGES * 3 + 500;
		const outcome = convertChatParts(chatOf(claudeChain(n)), undefined);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.value.partCount).toBe(4);
		expect(outcome.value.messageCount).toBe(n);
		const seen = new Set<string>();
		let sourceMessages = 0;
		let part = 0;
		for (const p of outcome.value.parts()) {
			part += 1;
			const [root, ...rest] = p.messages;
			sourceMessages += p.sourceMessages;
			expect(rest.length).toBeLessThanOrEqual(MAX_IMPORTED_MESSAGES);
			expect(p.title).toBe(`a long chat (part ${part} of 4)`);
			// One line from the part's own root: the bound one conversation is held to, N(N+1)/2 ids at most.
			const ids = rest.reduce((sum, m) => sum + m.ancestors!.length, 0);
			expect(ids).toBeLessThanOrEqual((MAX_IMPORTED_MESSAGES * (MAX_IMPORTED_MESSAGES + 1)) / 2);
			const here = new Set(p.messages.map((m) => m.id));
			for (const m of rest) {
				expect(m.ancestors![0]).toBe(root.id);
				expect(m.children!.every((c) => here.has(c))).toBe(true);
				expect(seen.has(m.id)).toBe(false);
				seen.add(m.id);
			}
			expect(root.children).toEqual([rest[0].id]);
		}
		expect(part).toBe(4);
		expect(seen.size).toBe(n);
		expect(sourceMessages).toBe(n);
	});

	it("keeps every message of a chat at the upload limit, part by part", () => {
		// About 90,000 one-letter messages fit in the 4.5 MB upload limit. That is 90 parts of about half a
		// million ancestor ids each, built one after another, so this takes seconds rather than milliseconds.
		const outcome = convertChatParts(chatOf(claudeChain(90_000)), undefined);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		let stored = 0;
		let deepest = 0;
		for (const p of outcome.value.parts()) {
			stored += p.messages.length - 1;
			for (const m of p.messages) deepest = Math.max(deepest, m.ancestors!.length);
		}
		expect(stored).toBe(90_000);
		expect(deepest).toBe(MAX_IMPORTED_MESSAGES);
	}, 60_000);

	it("hangs a branch whose parent fell in an earlier part off its own part's root", () => {
		// q0 <- a0 <- q1 <- a1, and a second answer b0 to q0, sent after a1. With a cap of 3 the walk takes
		// q0, a0, q1, then a1 and b0 go to the second part.
		const blob = {
			history: {
				messages: {
					q0: { id: "q0", parentId: null, role: "user", content: "q0", timestamp: 1 },
					a0: { id: "a0", parentId: "q0", role: "assistant", content: "a0", timestamp: 2 },
					q1: { id: "q1", parentId: "a0", role: "user", content: "q1", timestamp: 3 },
					a1: { id: "a1", parentId: "q1", role: "assistant", content: "a1", timestamp: 4 },
					b0: { id: "b0", parentId: "q0", role: "assistant", content: "b0", timestamp: 5 },
				},
			},
		};
		const chat: SourceChat = { id: "c", userId: "u", title: "t", blob, createdAt: 1_760_000_000, updatedAt: 1_760_000_100, archived: false, pinned: false, folderId: null, tags: [] };
		const outcome = convertChatParts(chat, undefined, undefined, 3);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		const [first, second] = [...outcome.value.parts()];
		const text = (p: typeof first) => p.messages.slice(1).map((m) => m.content);
		expect(text(first)).toEqual(["q0", "a0", "q1"]);
		expect(text(second)).toEqual(["a1", "b0"]);
		const q0 = first.messages[1];
		expect(q0.children).toEqual([first.messages[2].id]);
		expect(first.messages[3].children).toEqual([]);
		expect(second.messages[0].children).toEqual([second.messages[1].id, second.messages[2].id]);
		expect(second.sourceId).toBe("c#part-2");
		expect(first.sourceId).toBe("c");
	});

	it("converts at the limit, each message carrying its full path from the root", () => {
		const outcome = convertChat(chatOf(claudeChain(MAX_IMPORTED_MESSAGES)), undefined);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		const { messages } = outcome.value;
		expect(messages).toHaveLength(MAX_IMPORTED_MESSAGES + 1);
		expect(messages.at(-1)!.ancestors).toHaveLength(MAX_IMPORTED_MESSAGES);
	});

	it("walks a long run of messages that aren't imported once, not once for each imported message below it", () => {
		// 50,000 system messages in a line, with 900 answers hanging from the last one. Each answer's nearest
		// imported ancestor is the question at the top of the run.
		const run = 50_000;
		const blob = {
			history: {
				messages: {
					q: { id: "q", parentId: null, role: "user", content: "question", timestamp: 1 },
					...Object.fromEntries(
						Array.from({ length: run }, (_, i) => [`s${i}`, { id: `s${i}`, parentId: i ? `s${i - 1}` : "q", role: "system", content: "", timestamp: 1 }])
					),
					...Object.fromEntries(
						Array.from({ length: 900 }, (_, i) => [`a${i}`, { id: `a${i}`, parentId: `s${run - 1}`, role: "assistant", content: "answer", timestamp: 2 }])
					),
				},
			},
		};
		const chat: SourceChat = {
			id: "c",
			userId: "u",
			title: "t",
			blob,
			createdAt: 1_760_000_000,
			updatedAt: 1_760_000_100,
			archived: false,
			pinned: false,
			folderId: null,
			tags: [],
		};
		const started = performance.now();
		const outcome = convertChat(chat, undefined);
		const ms = performance.now() - started;
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		const question = outcome.value.messages[1];
		expect(question.children).toHaveLength(900);
		// The old walk took 45 million steps here; the remembered one takes about 51,000.
		expect(ms).toBeLessThan(2_000);
	});
});

describe("a parent loop through an imported message", () => {
	// id1 (user) -> s1 (system) -> id1, and id2 (assistant) under s1: both orders of walking give the same tree.
	const loopChat = (order: "id1-first" | "id2-first"): SourceChat => {
		const id1 = { id: "id1", parentId: "s1", role: "user", content: "question", timestamp: 1 };
		const s1 = { id: "s1", parentId: "id1", role: "system", content: "", timestamp: 1 };
		const id2 = { id: "id2", parentId: "s1", role: "assistant", content: "answer", timestamp: 2 };
		const messages = order === "id1-first" ? { id1, s1, id2 } : { id2, s1, id1 };
		return {
			id: "c",
			userId: "u",
			title: "t",
			blob: { history: { messages } },
			createdAt: 1_760_000_000,
			updatedAt: 1_760_000_100,
			archived: false,
			pinned: false,
			folderId: null,
			tags: [],
		};
	};

	it.each(["id1-first", "id2-first"] as const)("attaches the looped message to the root and keeps its answer below it (%s)", (order) => {
		const outcome = convertChat(loopChat(order), undefined);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		const [root, ...rest] = outcome.value.messages;
		expect(rest).toHaveLength(2);
		const question = rest.find((m) => m.content === "question")!;
		const answer = rest.find((m) => m.content === "answer")!;
		expect(root.children).toEqual([question.id]);
		expect(question.children).toEqual([answer.id]);
		expect(outcome.value.skipped.filter((s) => s.reason.includes("cycle"))).toEqual([]);
	});
});
