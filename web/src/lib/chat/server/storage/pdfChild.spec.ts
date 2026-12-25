import { randomBytes } from "node:crypto";
import { createDeflate } from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractTextFromUpload, RagExtractError } from "../rag/extractFile";
import { scanFileForCsam, UnscannableFileError } from "./embeddedImageScan";
import { pngFramer } from "./pdfChild";

/** `total` bytes of `fill`, deflated a megabyte at a time, so the test never holds the expanded bytes. */
async function deflated(fill: number, total: number): Promise<Buffer> {
	const z = createDeflate({ level: 9 });
	const out: Buffer[] = [];
	z.on("data", (c: Buffer) => out.push(c));
	const done = new Promise((r) => z.on("end", r));
	const chunk = Buffer.alloc(1 << 20, fill);
	for (let i = 0; i < total >> 20; i++) if (!z.write(chunk)) await new Promise((r) => z.once("drain", r));
	z.end();
	await done;
	return Buffer.concat(out);
}

function pdf(objects: Buffer[]): Uint8Array {
	const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")];
	const offsets: number[] = [];
	let at = parts[0].length;
	objects.forEach((o, i) => {
		const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from("\nendobj\n")]);
		offsets.push(at);
		parts.push(b);
		at += b.length;
	});
	const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)];
	parts.push(Buffer.from(`${xref.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
	return new Uint8Array(Buffer.concat(parts));
}

const stream = (dict: string, data: Buffer) =>
	Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, Buffer.from("\nendstream")]);
const head = [Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"), Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>")];

/** One page whose content stream inflates to 1 GiB of spaces: valid, and about a megabyte on disk. */
async function streamBomb(): Promise<Uint8Array> {
	return pdf([...head, Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>"),
		stream("/Filter /FlateDecode", await deflated(0x20, 1 << 30))]);
}

/** One 20000 x 20000 RGB picture, 1.2 GB of pixels, painted on one page. */
async function hugeImage(): Promise<Uint8Array> {
	const side = 20_000;
	return pdf([...head,
		Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>"),
		stream("", Buffer.from("q 612 0 0 792 0 0 cm /Im0 Do Q")),
		stream(`/Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
			await deflated(0, side * side * 3))]);
}

/** Run `work`, beating every 50 ms: the longest gap between beats and how far this process's memory grew. */
async function watching(work: () => Promise<unknown>) {
	let last = Date.now();
	let worstStallMs = 0;
	const beat = setInterval(() => {
		worstStallMs = Math.max(worstStallMs, Date.now() - last);
		last = Date.now();
	}, 50);
	const rssBefore = process.memoryUsage().rss;
	let peak = rssBefore;
	const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
	const outcome = await work().then(() => "resolved", (e: unknown) => e);
	clearInterval(beat);
	clearInterval(sample);
	return { outcome, worstStallMs, grewMB: (peak - rssBefore) / 2 ** 20 };
}

const quietLog = { info: () => {}, warn: () => {} };

describe("a crafted PDF is parsed where it can't stall or crash the server", () => {
	it("a stream that inflates to a gigabyte is refused, and the server keeps answering", async () => {
		const bytes = await streamBomb();
		expect(bytes.length).toBeLessThan(3 * 1024 * 1024);
		const scan = await watching(() => scanFileForCsam(new Blob([new Uint8Array(bytes)]), "bomb.pdf", "pdf", { scan: async () => ({ status: "clean" }), logger: quietLog }));
		expect(scan.outcome).toBeInstanceOf(UnscannableFileError);
		const text = await watching(() => extractTextFromUpload({ bytes, name: "bomb.pdf", kind: "pdf" }));
		expect(text.outcome).toBeInstanceOf(RagExtractError);
		for (const run of [scan, text]) {
			expect(run.worstStallMs).toBeLessThan(1_000);
			expect(run.grewMB).toBeLessThan(150);
		}
	}, 60_000);

	it("a picture of 1.2 GB of pixels is refused, and the server keeps answering", async () => {
		const bytes = await hugeImage();
		expect(bytes.length).toBeLessThan(3 * 1024 * 1024);
		const scan = await watching(() => scanFileForCsam(new Blob([new Uint8Array(bytes)]), "image.pdf", "pdf", { scan: async () => ({ status: "clean" }), logger: quietLog }));
		expect(scan.outcome).toBeInstanceOf(UnscannableFileError);
		expect(scan.worstStallMs).toBeLessThan(1_000);
		expect(scan.grewMB).toBeLessThan(150);
	}, 60_000);

	it("one picture painted on a page 300 times is checked once, and the server keeps what it needs only", async () => {
		const side = 600;
		const paint = Buffer.from("q 1 0 0 1 0 0 cm /Im0 Do Q\n".repeat(300));
		const bytes = pdf([
			...head,
			Buffer.from(
				"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>"
			),
			stream("", paint),
			stream(`/Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceRGB /BitsPerComponent 8`, randomBytes(side * side * 3)),
		]);
		const collected: Buffer[] = [];
		const run = await watching(() =>
			scanFileForCsam(new Blob([new Uint8Array(bytes)]), "logo.pdf", "pdf", { scan: async () => ({ status: "clean" }), logger: quietLog, collected })
		);
		expect(run.outcome).toBe("resolved");
		expect(collected).toHaveLength(1);
		expect(run.grewMB).toBeLessThan(150);
	}, 60_000);
});

describe("the scan child's output is split into its pictures", () => {
	it("frames split across chunks at any byte come out whole and in order", () => {
		const frame = (s: string) => {
			const body = Buffer.from(s);
			const len = Buffer.alloc(4);
			len.writeUInt32BE(body.length);
			return Buffer.concat([len, body]);
		};
		const all = Buffer.concat([frame("first"), frame(""), frame("third picture")]);
		for (const size of [1, 2, 3, 5, all.length]) {
			const got: string[] = [];
			const feed = pngFramer((png) => got.push(png.toString()));
			for (let at = 0; at < all.length; at += size) feed(all.subarray(at, at + size));
			expect(got).toEqual(["first", "", "third picture"]);
		}
	});
});
