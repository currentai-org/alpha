/**
 * A Word file is measured before mammoth reads it, because mammoth parses in the web process and cannot
 * be interrupted. A small file that unpacks to tens of MB is refused with a line the turn carries, and the
 * process goes on answering meanwhile; a long ordinary one is still read.
 */
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { prepareTurnMedia } from "$lib/chat/server/chat/prepareTurnMedia";
import { extractTextFromUpload } from "./extractFile";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

async function docx(body: string): Promise<Buffer> {
	const zip = new JSZip();
	zip.file(
		"[Content_Types].xml",
		`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${DOCX}.main+xml"/></Types>`
	);
	zip.file(
		"_rels/.rels",
		'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
	);
	zip.file(
		"word/document.xml",
		`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
	);
	return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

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

describe("a Word file that unpacks too far", () => {
	it("is refused in the turn as unreadable, with the reason, while the process keeps turning", async () => {
		const bytes = await docx("<w:p/>".repeat(4_000_000));
		expect(bytes.length).toBeLessThan(100_000);

		const { result, stall } = await longestStall(() =>
			prepareTurnMedia(
				[{ id: "m1", from: "user", content: "Summarise this", files: [{ type: "hash", value: "sha", mime: DOCX, name: "long.docx" }] }] as never,
				"c".repeat(24) as never,
				{
					readDocuments: true,
					downloadFile: async () => ({ type: "base64", value: bytes.toString("base64"), mime: DOCX, name: "long.docx" }),
				} as never
			)
		);
		expect(JSON.stringify([...result.messages.values()])).toContain("too large to read");
		expect(stall).toBeLessThan(500);
	});
});

describe("a long ordinary Word file", () => {
	it("is still read, 100,000 words with styled runs", async () => {
		const run = (text: string) =>
			`<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
		const paragraph = `<w:p><w:pPr><w:pStyle w:val="BodyText"/></w:pPr>${run("The committee met in the spring and agreed ")}${run("to publish the minutes of every meeting since. ")}</w:p>`;
		const bytes = await docx(paragraph.repeat(6_250));
		const { text } = await extractTextFromUpload({ bytes, name: "minutes.docx", kind: "docx" });
		expect(text.startsWith("The committee met in the spring")).toBe(true);
		expect(text.length).toBe(200_000);
	});
});
