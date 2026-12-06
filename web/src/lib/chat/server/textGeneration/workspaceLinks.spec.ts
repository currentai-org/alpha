import { describe, expect, it } from "vitest";
import { artifactHref, correctWorkspaceLinks } from "./workspaceLinks";

const CONV = "6b1495e0e41eecd2668893f0";
const pdf = { sha: "a".repeat(64), agentPath: "note_comite.pdf" };
const csv = { sha: "b".repeat(64), agentPath: "expenses_december_2026.csv" };

describe("the workspace links an answer names", () => {
	it("points a link at the file the turn saved, by path or by its only file of that name", () => {
		const { text, unlinked } = correctWorkspaceLinks(
			"Here it is: [note](note_comite.pdf) and [csv](attachments/expenses_december_2026.csv).",
			[pdf, csv],
			CONV
		);
		expect(text).toBe(
			`Here it is: [note](${artifactHref(CONV, pdf)}) and [csv](${artifactHref(CONV, csv)}).`
		);
		expect(text).toContain(`/conversation/${CONV}/agent-artifact/note_comite.pdf?saved=${pdf.sha}`);
		expect(unlinked).toEqual([]);
	});

	it("unlinks a file no call wrote, keeping its words, so no dead download is offered", () => {
		const { text, unlinked } = correctWorkspaceLinks(
			"Voici votre note : **[Télécharger note_depenses_comite.pdf](sandbox/note_depenses_comite.pdf)**",
			[{ sha: "c".repeat(64), agentPath: "note_depenses.md" }],
			CONV
		);
		expect(text).toBe("Voici votre note : **Télécharger note_depenses_comite.pdf**");
		expect(unlinked).toEqual(["sandbox/note_depenses_comite.pdf"]);
	});

	it("points a sandbox: link at the saved file, with one, two or no slashes after the scheme", () => {
		const docx = { sha: "f".repeat(64), agentPath: "volunteer_thank_you.docx" };
		const { text, unlinked } = correctWorkspaceLinks(
			"[a](sandbox://volunteer_thank_you.docx) [b](sandbox:/volunteer_thank_you.docx) [c](sandbox:volunteer_thank_you.docx)",
			[docx],
			CONV
		);
		const href = artifactHref(CONV, docx);
		expect(text).toBe(`[a](${href}) [b](${href}) [c](${href})`);
		expect(unlinked).toEqual([]);
	});

	it("unlinks a sandbox: link to a file no call wrote", () => {
		const { text, unlinked } = correctWorkspaceLinks("[deck](sandbox://deck.pdf)", [pdf], CONV);
		expect(text).toBe("deck");
		expect(unlinked).toEqual(["deck.pdf"]);
	});

	it("leaves web links, absolute paths, anchors and a link with no extension alone", () => {
		const answer =
			"[docs](https://example.org/a.pdf) [own](/conversation/x/output/abc) [top](#intro) [dir](reports/)";
		expect(correctWorkspaceLinks(answer, [], CONV)).toEqual({ text: answer, unlinked: [] });
	});

	it("does not guess between two saved files with the same name", () => {
		const a = { sha: "d".repeat(64), agentPath: "a/out.csv" };
		const b = { sha: "e".repeat(64), agentPath: "b/out.csv" };
		const { text, unlinked } = correctWorkspaceLinks("[out](out.csv)", [a, b], CONV);
		expect(text).toBe("out");
		expect(unlinked).toEqual(["out.csv"]);
	});
});
