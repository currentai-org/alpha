import { describe, expect, it, vi } from "vitest";

// The honesty stream's semantic hedge pass embeds sentences; nothing here is a hedge.
vi.mock("$lib/chat/server/rag/embed", () => ({
	embedTexts: vi.fn((texts: string[]) => Promise.resolve(texts.map(() => [0, 1, 0]))),
	cosine: () => 0,
}));

import { honestyScreenStream } from "./honestyStream";
import { artifactHref, EARLIER_COPY, workspaceLinksStage } from "./workspaceLinks";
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

	it("a link to a file only an earlier message saved opens that copy and says it is the earlier one", async () => {
		const old = { sha: "1".repeat(64), agentPath: "report.xlsx" };
		const newer = { sha: "2".repeat(64), agentPath: "report.xlsx" };
		const text = await finalText(
			workspaceLinksStage(honesty(src(generation("Here it is again: [report](report.xlsx)."))), {
				conversationId: CONV,
				earlier: [newer, old],
				language: () => Promise.resolve("fr"),
			})
		);
		expect(text).toBe(`Here it is again: [report](${artifactHref(CONV, newer)}) ${EARLIER_COPY.fr}.`);
	});

	it("an update whose write failed never passes the earlier copy off as the updated file", async () => {
		const old = { sha: "1".repeat(64), agentPath: "report.xlsx" };
		const answer = "Here is your updated [report.xlsx](sandbox/report.xlsx) with the new totals.";
		// The turn wrote nothing: its File updates are absent, so the only report.xlsx is turn 1's.
		const events: MessageUpdate[] = [{ type: MessageUpdateType.FinalAnswer, text: answer, interrupted: false }];
		const text = await finalText(workspaceLinksStage(src(events), { conversationId: CONV, earlier: [old] }));
		expect(text).toBe(
			`Here is your updated [report.xlsx](${artifactHref(CONV, old)}) (the copy saved earlier in this conversation) with the new totals.`
		);
	});

	it("a file this answer wrote wins over an earlier copy of the same path, with no mark", async () => {
		const old = { sha: "1".repeat(64), agentPath: "days_and_hours.xlsx" };
		const language = vi.fn(() => Promise.resolve("en" as const));
		const text = await finalText(workspaceLinksStage(honesty(src(generation(ANSWER))), { conversationId: CONV, earlier: [old], language }));
		expect(text).toBe(`Here is your spreadsheet:\n\n[Download days_and_hours.xlsx](${artifactHref(CONV, file)})`);
		expect(language).not.toHaveBeenCalled();
	});

	it("a file this message already holds, from a resumed turn's earlier rounds, counts as this answer's", async () => {
		const mine = { sha: "3".repeat(64), agentPath: "squares.csv" };
		const events: MessageUpdate[] = [{ type: MessageUpdateType.FinalAnswer, text: "See [squares](squares.csv).", interrupted: false }];
		const text = await finalText(workspaceLinksStage(src(events), { conversationId: CONV, saved: [mine] }));
		expect(text).toBe(`See [squares](${artifactHref(CONV, mine)}).`);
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
