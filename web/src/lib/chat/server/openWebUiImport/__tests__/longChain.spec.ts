import { describe, expect, it } from "vitest";
import { convertChat, MAX_IMPORTED_MESSAGES } from "../convert";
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
	it("is refused before conversion when it has more messages than one conversation can hold, naming the limit", () => {
		// About 90,000 one-letter messages fit in the 4.5 MB upload limit.
		const text = claudeChain(90_000);
		expect(text.length).toBeLessThan(4_500_000);
		const outcome = convertChat(chatOf(text), undefined);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toContain(String(MAX_IMPORTED_MESSAGES));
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
