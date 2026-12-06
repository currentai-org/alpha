import { describe, expect, it, vi } from "vitest";

// The honesty stream's semantic hedge pass embeds sentences; nothing here is a hedge.
vi.mock("$lib/chat/server/rag/embed", () => ({
	embedTexts: vi.fn((texts: string[]) => Promise.resolve(texts.map(() => [0, 1, 0]))),
	cosine: () => 0,
}));

import { honestyScreenStream } from "./honestyStream";
import { artifactHref, workspaceLinksStage } from "./workspaceLinks";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";

const CONV = "6b14b16e3942c863401978a2";
const file = { name: "days_and_hours.xlsx", sha: "6".repeat(64), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", agentPath: "days_and_hours.xlsx" };
// What a model wrote on alpha develop: a link to the workspace path, which opens nothing.
const ANSWER = "Here is your spreadsheet:\n\n[Download days_and_hours.xlsx](sandbox/days_and_hours.xlsx)";

async function* src(events: MessageUpdate[]): AsyncGenerator<MessageUpdate> {
	for (const e of events) yield e;
}
function generation(text: string): MessageUpdate[] {
	const tokens: MessageUpdate[] = [];
	for (let i = 0; i < text.length; i += 7) tokens.push({ type: MessageUpdateType.Stream, token: text.slice(i, i + 7) });
	return [{ type: MessageUpdateType.File, ...file }, ...tokens, { type: MessageUpdateType.FinalAnswer, text, interrupted: false }];
}
const honesty = (s: AsyncIterable<MessageUpdate>) => honestyScreenStream(s, { grounded: false, sources: [], allowedUrls: [] });
async function finalText(s: AsyncIterable<MessageUpdate>): Promise<string | undefined> {
	let text: string | undefined;
	for await (const e of s) if (e.type === MessageUpdateType.FinalAnswer) text = e.text;
	return text;
}

describe("the stored answer's links to files the turn wrote, after the honesty stream", () => {
	it("opens the saved file, with nothing of the dead link or a spliced tail left", async () => {
		const text = await finalText(workspaceLinksStage(honesty(src(generation(ANSWER))), { conversationId: CONV }));
		expect(text).toBe(`Here is your spreadsheet:\n\n[Download days_and_hours.xlsx](${artifactHref(CONV, file)})`);
	});

	it("unlinks a file no call wrote and reports its path once", async () => {
		const onUnlinked = vi.fn();
		const text = await finalText(
			workspaceLinksStage(honesty(src(generation(`${ANSWER} and [deck](sandbox/deck.pdf).`))), { conversationId: CONV, onUnlinked })
		);
		expect(text).toBe(
			`Here is your spreadsheet:\n\n[Download days_and_hours.xlsx](${artifactHref(CONV, file)}) and deck (this file was not created).`
		);
		expect(onUnlinked).toHaveBeenCalledExactlyOnceWith(["sandbox/deck.pdf"], 1);
	});

	it("says a missing file was not made in the language the person wrote in", async () => {
		const text = await finalText(
			workspaceLinksStage(honesty(src(generation("Aquí tienes [el informe](sandbox/informe.pdf)."))), {
				conversationId: CONV,
				language: () => Promise.resolve("es"),
			})
		);
		expect(text).toBe("Aquí tienes el informe (este archivo no se creó).");
	});

	it("never waits on the language when every link names a file the turn wrote", async () => {
		const language = vi.fn(() => new Promise<never>(() => {}));
		const text = await finalText(workspaceLinksStage(honesty(src(generation(ANSWER))), { conversationId: CONV, language }));
		expect(text).toContain(artifactHref(CONV, file));
		expect(language).not.toHaveBeenCalled();
	});

	it("points a link again at a file an earlier turn saved, the newest copy of its path", async () => {
		const old = { sha: "1".repeat(64), agentPath: "report.xlsx" };
		const newer = { sha: "2".repeat(64), agentPath: "report.xlsx" };
		const language = vi.fn(() => Promise.resolve("en" as const));
		const text = await finalText(
			workspaceLinksStage(honesty(src(generation("Here it is again: [report](report.xlsx)."))), {
				conversationId: CONV,
				earlier: [newer, old],
				language,
			})
		);
		expect(text).toBe(`Here it is again: [report](${artifactHref(CONV, newer)}).`);
		expect(language).not.toHaveBeenCalled();
	});

	it("falls back to English when the language read fails", async () => {
		const text = await finalText(
			workspaceLinksStage(honesty(src(generation("See [deck](deck.pdf)."))), {
				conversationId: CONV,
				language: () => Promise.reject(new Error("detector down")),
			})
		);
		expect(text).toBe("See deck (this file was not created).");
	});

	it("leaves a decline the output screen wrote alone", async () => {
		const decline: MessageUpdate = { type: MessageUpdateType.FinalAnswer, text: "", interrupted: false, declineText: "[x](a.pdf)" };
		const out: MessageUpdate[] = [];
		for await (const e of workspaceLinksStage(src([decline]), { conversationId: CONV })) out.push(e);
		expect(out).toEqual([decline]);
	});
});
