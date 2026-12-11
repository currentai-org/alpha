// Settings › Data & privacy › Your usage reads these totals. Every conversation stores a hidden
// system prompt as its first message, which the visitor never sees, so it must not reach the tiles.
import { describe, expect, it, afterEach } from "vitest";
import { getAccountUsage } from "$lib/chat/server/accountUsage";
import {
	createTestLocals,
	createTestConversation,
	cleanupTestData,
} from "$lib/chat/server/api/__tests__/testHelpers";
import type { Message } from "$lib/chat/types/Message";

function msg(from: Message["from"], content: string): Message {
	return { from, id: crypto.randomUUID(), content };
}

describe.sequential("getAccountUsage", () => {
	afterEach(async () => {
		await cleanupTestData();
	});

	it("counts only the messages a visitor sees in Total messages, leaving out each conversation's system prompt", async () => {
		const locals = createTestLocals();
		for (let i = 0; i < 3; i++) {
			await createTestConversation(locals, {
				messages: [msg("system", "You are Alpha."), msg("user", "hello"), msg("assistant", "hi there")],
			});
		}

		const { totals } = await getAccountUsage(locals);

		expect(totals).toEqual({ conversations: 3, messages: 6, userMessages: 3, characters: 15 });
	});

	it("counts a sealed message's characters from its stored length, since its content is stored empty", async () => {
		const locals = createTestLocals();
		const sealedQuestion: Message = { ...msg("user", ""), sealed: "c2VhbGVk", sealedRev: 0, chars: 11 };
		await createTestConversation(locals, {
			messages: [msg("system", ""), sealedQuestion, msg("user", "hello")],
		});

		const { totals } = await getAccountUsage(locals);

		expect(totals.characters).toBe(16);
	});
	it("totals answers and provider tokens per model over the window, leaving out older answers", async () => {
		const locals = createTestLocals();
		const now = new Date();
		const old = new Date(Date.now() - 60 * 86_400_000);
		const answer = (model: string | undefined, tokens: Message["tokens"], createdAt = now): Message => ({
			...msg("assistant", "an answer"),
			createdAt,
			...(model ? { routerMetadata: { route: "", model } } : {}),
			...(tokens ? { tokens } : {}),
		});
		await createTestConversation(locals, {
			model: "mistral-large-2610",
			messages: [
				msg("user", "q"),
				answer(undefined, { input: 900, output: 120 }),
				answer(undefined, { input: 1000, output: 80 }),
				answer("apertus-70b", { input: 50, output: 5 }),
				// No usage report: a turn, no tokens.
				answer("apertus-70b", undefined),
				// Older than the window.
				answer("apertus-70b", { input: 7, output: 7 }, old),
			],
		});

		const { byModel } = await getAccountUsage(locals);

		expect(byModel.map(({ name: _name, ...row }) => row)).toEqual([
			{ model: "apertus-70b", turns: 2, inputTokens: 50, outputTokens: 5 },
			{ model: "mistral-large-2610", turns: 2, inputTokens: 1900, outputTokens: 200 },
		]);
	});
});
