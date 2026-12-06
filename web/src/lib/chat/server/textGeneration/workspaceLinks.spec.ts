import { describe, expect, it } from "vitest";
import { artifactHref, correctWorkspaceLinks, EARLIER_COPY, NOT_MADE, savedTurnFiles } from "./workspaceLinks";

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

	it("unlinks a file no call wrote and says in the person's language it was not made", () => {
		const { text, unlinked } = correctWorkspaceLinks(
			"Voici votre note : **[Télécharger note_depenses_comite.pdf](sandbox/note_depenses_comite.pdf)**",
			[{ sha: "c".repeat(64), agentPath: "note_depenses.md" }],
			CONV,
			"fr"
		);
		expect(text).toBe("Voici votre note : **Télécharger note_depenses_comite.pdf (ce fichier n'a pas été créé)**");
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
		expect(text).toBe("deck (this file was not created)");
		expect(unlinked).toEqual(["deck.pdf"]);
	});

	it("leaves web links, absolute paths, anchors and a link with no extension alone", () => {
		const answer =
			"[docs](https://example.org/a.pdf) [own](/conversation/x/output/abc) [top](#intro) [dir](reports/)";
		expect(correctWorkspaceLinks(answer, [], CONV)).toEqual({ text: answer, unlinked: [], earlierCopies: [] });
	});

	it("does not guess between two saved files with the same name", () => {
		const a = { sha: "d".repeat(64), agentPath: "a/out.csv" };
		const b = { sha: "e".repeat(64), agentPath: "b/out.csv" };
		const { text, unlinked } = correctWorkspaceLinks("[out](out.csv)", [a, b], CONV);
		// Both exist, so the unlinked name carries no mark saying the file was not made.
		expect(text).toBe("out");
		expect(unlinked).toEqual([]);
	});

	it("does not guess between two earlier copies with the same name, and does not deny either exists", () => {
		const a = { sha: "d".repeat(64), agentPath: "a/out.csv" };
		const b = { sha: "e".repeat(64), agentPath: "b/out.csv" };
		expect(correctWorkspaceLinks("[out](out.csv)", [], CONV, "en", [a, b])).toEqual({ text: "out", unlinked: [], earlierCopies: [] });
	});

	it("names the path of an unlinked file whose link had no words", () => {
		expect(correctWorkspaceLinks("Saved: [](report.xlsx)", [], CONV, "de").text).toBe(
			"Saved: `report.xlsx` (diese Datei wurde nicht erstellt)"
		);
	});

	it("has both marks in every language a decline reads in, each different from the English", () => {
		for (const marks of [NOT_MADE, EARLIER_COPY])
			for (const [lang, words] of Object.entries(marks)) {
				expect(words, lang).toMatch(/^\(.+\)$/);
				if (lang !== "en") expect(words, lang).not.toBe(marks.en);
			}
	});

	it("reads a message's agent files newest first and skips files no agent wrote", () => {
		expect(
			savedTurnFiles([
				{ value: "a".repeat(64), agentPath: "one.csv" },
				{ value: "upload" },
				{ value: "b".repeat(64), agentPath: "two.csv" },
			])
		).toEqual([
			{ sha: "b".repeat(64), agentPath: "two.csv" },
			{ sha: "a".repeat(64), agentPath: "one.csv" },
		]);
	});
});
