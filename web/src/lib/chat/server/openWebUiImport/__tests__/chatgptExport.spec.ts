// A ChatGPT export becomes the same Alpha tree ChatGPT showed: an edited question is a branch under the
// same parent, nodes the person never saw as a turn are left out without cutting a branch off, and a
// detail the person removes is gone from what the browser sends, title and metadata included.
import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import {
	chatgptExportText,
	countDetails,
	parseChatGptExport,
	prepareChatGpt,
	REMOVED_DETAIL,
	summarizeChatGpt,
} from "$lib/chat/shared/openWebUiImport/chatgptExport";
import { chatgptFixture, CHATGPT_FIXTURE_TITLES, FIXTURE_DETAIL } from "$lib/chat/shared/openWebUiImport/chatgptFixture";
import { UnsupportedSourceError } from "$lib/chat/shared/openWebUiImport/sourceSchema";
import { CHATGPT_CHAT_PREFIX, readChatGptExport } from "../readChatGptExport";
import { convertChat } from "../convert";
import type { Message } from "$lib/chat/types/Message";

const owner = { email: "person@example.org" };
const fixtureText = () => JSON.stringify(chatgptFixture());

function converted(title: string, text = fixtureText()) {
	const source = readChatGptExport(text, owner);
	const chat = source.chats.find((c) => c.title === title)!;
	const out = convertChat(chat, undefined);
	if (!out.ok) throw new Error(out.reason);
	return out.value;
}
const byText = (messages: Message[], t: string) => messages.find((m) => m.content.startsWith(t))!;

describe("a ChatGPT export read into Alpha conversations", () => {
	it("keeps an edited question as a second branch, and hangs an answer given after a tool call from its question", () => {
		const c = converted(CHATGPT_FIXTURE_TITLES.branched);
		const lisbon = byText(c.messages, "Plan three days in Lisbon");
		const porto = byText(c.messages, "Plan three days in Porto");
		const portoAnswer = byText(c.messages, "Day one: Ribeira");
		expect(byText(c.messages, "Day one: Alfama").ancestors).toContain(lisbon.id);
		expect(portoAnswer.ancestors).toContain(porto.id);
		expect(portoAnswer.ancestors).not.toContain(lisbon.id);
		expect(lisbon.from).toBe("user");
		expect(portoAnswer.from).toBe("assistant");
		// The two questions are siblings: the same parent lists both.
		const parent = c.messages.find((m) => m.children?.includes(lisbon.id))!;
		expect(parent.children).toEqual(expect.arrayContaining([lisbon.id, porto.id]));
		expect(c.messages.some((m) => m.content.includes("search(") || m.content.includes("São João"))).toBe(false);
	});

	it("opens a branched conversation on the branch ChatGPT showed", () => {
		const source = readChatGptExport(fixtureText(), owner);
		const chat = source.chats.find((c) => c.title === CHATGPT_FIXTURE_TITLES.branched)!;
		expect((chat.blob as { history: { currentId: string } }).history.currentId).toBe("p-a1b");
	});

	it("brings a message's words and leaves out an uploaded image's pointer", () => {
		const c = converted(CHATGPT_FIXTURE_TITLES.flat);
		const question = byText(c.messages, "Here is my starter");
		expect(question.content).toBe("Here is my starter after six hours. When should I feed it?");
	});

	it("skips an empty conversation and a project entry, and prefixes every id", () => {
		const source = readChatGptExport(fixtureText(), owner);
		expect(source.chats.map((c) => c.title).sort()).toEqual(
			[CHATGPT_FIXTURE_TITLES.branched, CHATGPT_FIXTURE_TITLES.flat, CHATGPT_FIXTURE_TITLES.unticked].sort()
		);
		for (const c of source.chats) expect(c.id.startsWith(CHATGPT_CHAT_PREFIX)).toBe(true);
	});

	it("reads a conversation whose chain is far deeper than the call stack", () => {
		const depth = 50_000;
		const mapping: Record<string, unknown> = {};
		for (let i = 0; i < depth; i++) {
			mapping[`n${i}`] = {
				id: `n${i}`,
				parent: i ? `n${i - 1}` : null,
				children: i < depth - 1 ? [`n${i + 1}`] : [],
				message: { author: { role: i % 2 ? "assistant" : "user" }, recipient: "all", content: { content_type: "text", parts: [`turn ${i}`] } },
			};
		}
		const text = JSON.stringify([{ id: "deep", title: "Long", current_node: `n${depth - 1}`, mapping }]);
		const blob = readChatGptExport(text, owner).chats[0].blob as { history: { messages: Record<string, unknown>; currentId: string } };
		expect(Object.keys(blob.history.messages)).toHaveLength(depth);
		expect(blob.history.currentId).toBe(`n${depth - 1}`);
	});

	it("refuses a file that is not a ChatGPT export", () => {
		expect(() => readChatGptExport("not json", owner)).toThrow(UnsupportedSourceError);
		expect(() => readChatGptExport(JSON.stringify([{ uuid: "x", chat_messages: [] }]), owner)).toThrow(UnsupportedSourceError);
	});

	it("reads conversations.json out of the export's ZIP", () => {
		const zip = zipSync({ "conversations.json": strToU8(fixtureText()), "user.json": strToU8("{}") });
		expect(parseChatGptExport(chatgptExportText(zip))).toHaveLength(4);
	});
});

describe("what the browser shows and sends", () => {
	const conversations = () => parseChatGptExport(fixtureText());

	it("lists each conversation with the turns a person saw", () => {
		const summaries = conversations().map(summarizeChatGpt);
		const branched = summaries.find((s) => s?.title === CHATGPT_FIXTURE_TITLES.branched)!;
		expect(branched.messages).toBe(4);
		expect(summaries.find((s) => s?.id === "6650a000-0000-4000-8000-000000000004")!.messages).toBe(0);
	});

	it("counts where a detail appears, ignoring case", () => {
		expect(countDetails(conversations(), [FIXTURE_DETAIL.toLowerCase()]).get(FIXTURE_DETAIL.toLowerCase())).toBe(2);
	});

	it("removes a marked detail from the words and the title, and sends no field the reader ignores", () => {
		const raw = conversations().map((c) => ({ ...c, title: `${c.title} with ${FIXTURE_DETAIL}` }));
		raw[0].mapping["p-u1"] = {
			...(raw[0].mapping["p-u1"] as object),
			message: { ...(raw[0].mapping["p-u1"] as { message: object }).message, metadata: { note: FIXTURE_DETAIL } },
		};
		const sent = JSON.stringify(raw.map((c) => prepareChatGpt(c, [FIXTURE_DETAIL])));
		expect(sent).not.toContain(FIXTURE_DETAIL);
		expect(sent).not.toContain("asset_pointer");
		const c = converted(`${CHATGPT_FIXTURE_TITLES.branched} with ${REMOVED_DETAIL}`, sent);
		expect(byText(c.messages, "Plan three days in Lisbon").content).toBe(`Plan three days in Lisbon for me and ${REMOVED_DETAIL}.`);
	});

	it("sends a conversation the reader reads the same way when nothing is removed", () => {
		const sent = JSON.stringify(conversations().map((c) => prepareChatGpt(c, [])));
		expect(readChatGptExport(sent, owner).chats).toEqual(readChatGptExport(fixtureText(), owner).chats);
	});
});
