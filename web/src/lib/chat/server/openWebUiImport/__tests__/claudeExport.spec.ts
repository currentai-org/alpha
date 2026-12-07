// A Claude.ai export becomes the same Alpha tree Claude showed: a retry's second answer is a branch under
// the same question, a flat export is one thread in order, attached text comes with its message, and the
// browser's batches each fit one request and between them hold every conversation.
import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { claudeExportText, parseClaudeExport } from "$lib/chat/shared/openWebUiImport/claudeExport";
import { batchForUpload } from "$lib/chat/shared/openWebUiImport/exportUpload";
import { claudeFixture, CLAUDE_FIXTURE_TITLES } from "$lib/chat/shared/openWebUiImport/claudeFixture";
import { UnsupportedSourceError } from "$lib/chat/shared/openWebUiImport/sourceSchema";
import { readClaudeExport } from "../readClaudeExport";
import { convertChat } from "../convert";
import type { Message } from "$lib/chat/types/Message";

const owner = { email: "person@example.org" };

function converted(title: string) {
	const source = readClaudeExport(JSON.stringify(claudeFixture()), owner);
	const chat = source.chats.find((c) => c.title === title)!;
	const out = convertChat(chat, undefined);
	if (!out.ok) throw new Error(out.reason);
	return out.value;
}
const byText = (messages: Message[], t: string) => messages.find((m) => m.content.startsWith(t))!;

describe("a Claude export read into Alpha conversations", () => {
	it("keeps a retry's two answers as branches under the same question, and the thread that follows each", () => {
		const c = converted(CLAUDE_FIXTURE_TITLES.branched);
		expect(c.messages).toHaveLength(6);
		const question = byText(c.messages, "Which vegetables");
		const first = byText(c.messages, "Lettuce");
		const retry = byText(c.messages, "Leafy greens");
		expect(question.children).toEqual([first.id, retry.id]);
		expect(first.children).toEqual([]);
		const followUp = byText(c.messages, "How far apart");
		expect(retry.children).toEqual([followUp.id]);
		expect(byText(c.messages, "About 45").ancestors).toEqual([c.messages[0].id, question.id, retry.id, followUp.id]);
		expect(question.from).toBe("user");
		expect(retry.from).toBe("assistant");
	});

	it("reads a flat export as one thread in order, with each attachment's text and without thinking", () => {
		const c = converted(CLAUDE_FIXTURE_TITLES.flat);
		const [, h1, a1, h2] = c.messages;
		expect(h1.content).toBe("My starter smells of acetone. Here is my feeding log.\n\n[Attachment: feeding-log.txt]\nDay 1: 50 g flour, 50 g water");
		expect(a1.content).toBe("It is hungry. Feed it twice a day for a few days.");
		expect(h2.content).toBe("Thank you.");
		expect(h1.children).toEqual([a1.id]);
		expect(a1.children).toEqual([h2.id]);
	});

	it("leaves out an empty conversation and keys each chat on its Claude id", () => {
		const source = readClaudeExport(JSON.stringify(claudeFixture()), owner);
		expect(source.chats.map((c) => c.id)).toEqual(["claude-c1a00000-0000-4000-8000-000000000001", "claude-c1a00000-0000-4000-8000-000000000002"]);
	});

	it("opens the export ZIP, and refuses a ChatGPT or Open WebUI file by name", () => {
		const zip = zipSync({ "conversations.json": strToU8(JSON.stringify(claudeFixture())), "users.json": strToU8("[]") });
		expect(parseClaudeExport(claudeExportText(zip))).toHaveLength(3);
		expect(() => parseClaudeExport(JSON.stringify([{ id: "x", mapping: {} }]))).toThrow(UnsupportedSourceError);
		expect(() => parseClaudeExport(JSON.stringify([{ id: "x", chat: { history: { messages: {} } } }]))).toThrow(/not a Claude export/);
		expect(() => claudeExportText(zipSync({ "other.json": strToU8("[]") }))).toThrow(/no conversations.json/);
	});

	it("cuts the conversations into batches that each fit, keeps their order, and names one too large to send", () => {
		const all = claudeFixture();
		const sizes = all.map((c) => new TextEncoder().encode(JSON.stringify(c)).length);
		const max = Math.max(sizes[0], sizes[1]) + 10;
		const { batches, tooLarge } = batchForUpload(all, max);
		for (const b of batches) expect(new TextEncoder().encode(JSON.stringify(b)).length).toBeLessThanOrEqual(max);
		expect(batches.flat().map((c) => c.uuid)).toEqual(all.map((c) => c.uuid));
		expect(tooLarge).toEqual([]);

		const small = batchForUpload(all, sizes[2] + 2);
		expect(small.tooLarge.map((c) => c.uuid)).toEqual([all[0].uuid, all[1].uuid]);
		expect(small.batches.flat().map((c) => c.uuid)).toEqual([all[2].uuid]);
	});
});
