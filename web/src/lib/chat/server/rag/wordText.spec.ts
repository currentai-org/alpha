/**
 * A Word file is read in a process of its own (wordText.ts): whatever it unpacks to, the server goes on
 * answering and keeps its memory, and the person is told the file cannot be read.
 */
import { execFile } from "node:child_process";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareTurnMedia } from "$lib/chat/server/chat/prepareTurnMedia";
import { extractTextFromUpload } from "./extractFile";
import { WordFileTimeoutError, wordText } from "./wordText";

vi.mock("node:child_process", async (original) => {
	const actual = await original<typeof import("node:child_process")>();
	return { ...actual, execFile: vi.fn(actual.execFile) };
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const EMPTY_PARAGRAPH = "<w:p/>";

const relationships = (entries: [type: string, target: string][]) =>
	`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
		.map(([type, target], i) => `<Relationship Id="r${i}" Type="${RELS}/${type}" Target="${target}"/>`)
		.join("")}</Relationships>`;

/** A .docx with this body. `reread` has five more roles name the same part, so mammoth parses it six times. */
function docx(body: string, { reread = false } = {}): Buffer {
	const parts: Record<string, string> = {
		"[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${DOCX}.main+xml"/></Types>`,
		"_rels/.rels": relationships([["officeDocument", "word/document.xml"]]),
		"word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
	};
	if (reread) {
		const roles = ["styles", "numbering", "footnotes", "endnotes", "comments"];
		parts["word/_rels/document.xml.rels"] = relationships(roles.map((role) => [role, "document.xml"]));
	}
	return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)]))));
}

const sentence = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** The longest the event loop went without turning while `work` ran, in ms. */
async function longestStall<T>(work: () => Promise<T>): Promise<{ result: T; stall: number }> {
	let last = performance.now();
	let stall = 0;
	const note = () => {
		const now = performance.now();
		stall = Math.max(stall, now - last);
		last = now;
	};
	const timer = setInterval(note, 5);
	const result = await work();
	await new Promise((r) => setTimeout(r, 10));
	note();
	clearInterval(timer);
	return { result, stall };
}

/** The text a turn carries when this file is attached to it. */
async function turnWith(bytes: Buffer): Promise<string> {
	const { messages } = await prepareTurnMedia(
		[{ id: "m1", from: "user", content: "Summarise this", files: [{ type: "hash", value: "sha", mime: DOCX, name: "long.docx" }] }] as never,
		"c".repeat(24) as never,
		{
			readDocuments: true,
			downloadFile: async () => ({ type: "base64", value: bytes.toString("base64"), mime: DOCX, name: "long.docx" }),
		} as never
	);
	return JSON.stringify([...messages.values()]);
}

afterEach(() => vi.mocked(execFile).mockClear());

describe("a Word file that unpacks too far", () => {
	it.each([
		["499,000 empty paragraphs that six roles share", docx(EMPTY_PARAGRAPH.repeat(499_000), { reread: true })],
		["4,000,000 empty paragraphs that six roles share", docx(EMPTY_PARAGRAPH.repeat(4_000_000), { reread: true })],
		["70 MB of text", docx(sentence("a".repeat(70 * 1024 * 1024)))],
	])(
		"is refused in the turn with the reason, and the server goes on answering: %s",
		async (_what, bytes) => {
			expect(bytes.length).toBeLessThan(200_000);
			const { result, stall } = await longestStall(() => turnWith(bytes));
			expect(result).toContain("too large to read");
			expect(stall).toBeLessThan(500);
		},
		30_000
	);
});

describe("a Word file's process", () => {
	it("is given none of the server's environment", async () => {
		vi.stubEnv("A_SERVER_SECRET", "x");
		await wordText(docx(sentence("Hello")), 100, 20_000);
		expect(vi.mocked(execFile).mock.calls[0][2]).toMatchObject({ env: {} });
		vi.unstubAllEnvs();
	});

	it("runs alone: five files sent together are read one after another", async () => {
		const files = Array.from({ length: 5 }, (_, i) => wordText(docx(sentence(`File ${i}`)), 100, 20_000));
		let most = 0;
		const timer = setInterval(() => {
			const alive = vi.mocked(execFile).mock.results.filter(({ value }) => value.exitCode === null && value.signalCode === null);
			most = Math.max(most, alive.length);
		}, 5);
		expect(await Promise.all(files)).toEqual(["File 0", "File 1", "File 2", "File 3", "File 4"]);
		clearInterval(timer);
		expect(most).toBe(1);
	});

	it("is ended when time runs out, and the next file is still read", async () => {
		const slow = wordText(docx(EMPTY_PARAGRAPH.repeat(400_000)), 100, 400);
		const next = wordText(docx(sentence("Next")), 100, 20_000);
		await expect(slow).rejects.toThrow();
		expect(vi.mocked(execFile).mock.results[0].value.killed).toBe(true);
		expect(await next).toBe("Next");
	});

	it("is given its whole time once its turn comes: waiting behind someone else's slow file does not time it out", async () => {
		// The first file's process never finishes, so it holds the turn until its own time runs out.
		const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
		vi.mocked(execFile).mockImplementationOnce(((file: string, _args: string[], options: object, done: never) =>
			actual.execFile(file, ["-e", "setInterval(() => {}, 1000)"], options, done)) as never);
		const slow = wordText(docx(sentence("Slow")), 100, 1_000);
		const queued = wordText(docx(sentence("Queued")), 100, 600);
		await expect(slow).rejects.toThrow(WordFileTimeoutError);
		expect(await queued).toBe("Queued");
	});
});

describe("an ordinary Word file", () => {
	it("is still read when long, 250,000 words with styled runs", async () => {
		const run = (text: string) =>
			`<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
		const paragraph = `<w:p><w:pPr><w:pStyle w:val="BodyText"/></w:pPr>${run("The committee met in the spring and agreed ")}${run("to publish the minutes of every meeting since. ")}</w:p>`;
		const { text } = await extractTextFromUpload({ bytes: docx(paragraph.repeat(15_625)), name: "minutes.docx", kind: "docx" });
		expect(text.startsWith("The committee met in the spring")).toBe(true);
		expect(text.length).toBe(200_000);
	}, 30_000);

	it("keeps characters of every length whole", async () => {
		expect(await wordText(docx(sentence("Grüße, 世界 🌍")), 100, 20_000)).toBe("Grüße, 世界 🌍");
	});
});
