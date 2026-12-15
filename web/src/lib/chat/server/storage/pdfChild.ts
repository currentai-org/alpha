// A PDF parsed in a Node process of its own. pdf.js decodes streams and images into buffers outside the V8 heap,
// and a file of about a megabyte can expand to gigabytes, so inside the server one upload could end the process
// for everyone. Those buffers escape a heap limit. The parent reads the child's resident memory instead and
// kills it past RSS_LIMIT_MB, or when its time is up.
// A worker thread would not do: V8 aborts the whole process when some allocations in a worker fail.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

/** What the child may hold in memory, all of it. An ordinary PDF of a few hundred pages stays well under. */
export const RSS_LIMIT_MB = 384;
const HEAP_MB = 256;
const POLL_MS = 50;
/** A child exits with this when the file breaks one of its stated rules; stderr then says which. */
export const REFUSED_EXIT = 4;

/** Why a child gave no result: over its memory, out of time, or it refused or failed to read the file. */
export class PdfChildError extends Error {
	constructor(
		readonly kind: "memory" | "timeout" | "refused" | "failed",
		readonly reason: string,
		readonly pages?: number
	) {
		super(`pdf child ${kind}: ${reason}`);
	}
}

/** The process's resident memory in MB, read from /proc; null where there is none (not Linux, or it ended). */
async function rssMb(pid: number): Promise<number | null> {
	try {
		const status = await readFile(`/proc/${pid}/status`, "utf8");
		const kb = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
		return kb ? Number(kb) / 1024 : null;
	} catch {
		return null;
	}
}

/**
 * Run `script` (CommonJS source) in a child with no environment, hand it `bytes` on stdin and return its stdout.
 * The child is killed past RSS_LIMIT_MB, at `timeoutMs`, when `signal` aborts, or when its output passes
 * `maxOutput` bytes. A child that exits REFUSED_EXIT writes `REASON:<why>` (and `PAGES:<n>`) lines on stderr.
 */
export function runPdfChild(
	script: string,
	args: string[],
	bytes: Uint8Array,
	opts: { timeoutMs: number; maxOutput: number; signal?: AbortSignal }
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		if (opts.signal?.aborted || opts.timeoutMs <= 0) {
			return reject(new PdfChildError("timeout", "no time left"));
		}
		// No environment: the server's holds its secrets, and the child needs none of it.
		const child = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, "-e", script, ...args], {
			env: {},
			stdio: ["pipe", "pipe", "pipe"],
			signal: opts.signal,
			killSignal: "SIGKILL",
		});
		const out: Buffer[] = [];
		let outBytes = 0;
		let err = "";
		let killedFor: PdfChildError | null = null;
		const kill = (why: PdfChildError) => {
			killedFor ??= why;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(() => kill(new PdfChildError("timeout", `over ${opts.timeoutMs} ms`)), opts.timeoutMs);
		const poll = setInterval(async () => {
			const mb = child.pid ? await rssMb(child.pid) : null;
			if (mb !== null && mb > RSS_LIMIT_MB) kill(new PdfChildError("memory", `${Math.round(mb)} MB, over ${RSS_LIMIT_MB}`));
		}, POLL_MS);
		child.stdout.on("data", (chunk: Buffer) => {
			outBytes += chunk.length;
			if (outBytes > opts.maxOutput) return kill(new PdfChildError("refused", "output too large"));
			out.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (err.length < 4096) err += chunk.toString("utf8");
		});
		// A child that stops before it has read the whole file closes the pipe; the close below says why.
		child.stdin.on("error", () => {});
		child.on("error", (e) =>
			kill(new PdfChildError(e.name === "AbortError" ? "timeout" : "failed", e.name === "AbortError" ? "aborted" : e.message))
		);
		child.on("close", (code) => {
			clearTimeout(timer);
			clearInterval(poll);
			if (killedFor) return reject(killedFor);
			if (code === 0) return resolve(Buffer.concat(out));
			const reason = /^REASON:(.*)$/m.exec(err)?.[1] ?? `exit ${code}`;
			const pages = Number(/^PAGES:(\d+)$/m.exec(err)?.[1]) || undefined;
			// Out of heap, V8 aborts the child: SIGABRT, or 134 where a shell reports it.
			if (code === 134 || code === null) return reject(new PdfChildError("memory", "out of heap"));
			reject(new PdfChildError(code === REFUSED_EXIT ? "refused" : "failed", reason, pages));
		});
		child.stdin.end(bytes);
	});
}

/** Split the scan child's stdout into the PNGs it wrote, each led by its length as 4 bytes, big-endian. */
export function framedPngs(out: Buffer): Buffer[] {
	const pngs: Buffer[] = [];
	for (let at = 0; at + 4 <= out.length; ) {
		const n = out.readUInt32BE(at);
		pngs.push(out.subarray(at + 4, at + 4 + n));
		at += 4 + n;
	}
	return pngs;
}

const FAIL = `
const fail = (reason, pages) => {
	process.stderr.write("REASON:" + reason + "\\n" + (pages ? "PAGES:" + pages + "\\n" : ""));
	process.exit(${REFUSED_EXIT});
};
const input = async () => {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return new Uint8Array(Buffer.concat(chunks));
};
`;

/**
 * The text of every page. Arguments: where unpdf is, the page limit, the characters to keep. Refused before any
 * page is read when it has too many.
 */
export const TEXT_CHILD = `${FAIL}
const [unpdfPath, maxPages, maxChars] = process.argv.slice(1);
const { getDocumentProxy, extractText } = require(unpdfPath);
(async () => {
	let pdf;
	try { pdf = await getDocumentProxy(await input()); } catch { fail("pdf did not open"); }
	if (pdf.numPages > Number(maxPages)) fail("pdf has " + pdf.numPages + " pages", pdf.numPages);
	const { text } = await extractText(pdf, { mergePages: true });
	process.stdout.write(text.trim().slice(0, Number(maxChars)));
})().catch((e) => fail(String((e && e.message) || e).slice(0, 200)));
`;

/**
 * Every picture the PDF paints, each re-encoded as PNG and written as a 4-byte length and the PNG. Arguments:
 * where unpdf and sharp are, the page limit, the largest picture in pixels, how long to wait for one image object.
 * Every painting operator but a solid-colour mask counts; a picture pdf.js cannot decode refuses the file.
 * unpdf's own extractImages is not used: it reads paintImageXObject only, so an inline image is never seen, and it
 * skips an image pdf.js could not decode, so a JPEG 2000 picture would pass as clean.
 */
export const SCAN_CHILD = `${FAIL}
const [unpdfPath, sharpPath, maxPages, maxPixels, objectTimeoutMs] = process.argv.slice(1);
const { getDocumentProxy, getResolvedPDFJS } = require(unpdfPath);
const sharp = require(sharpPath);
const write = (buf) => new Promise((resolve) => {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(buf.length);
	if (process.stdout.write(Buffer.concat([len, buf]))) resolve();
	else process.stdout.once("drain", resolve);
});
const imagesFor = async (arg, page) => {
	if (typeof arg === "string") {
		const store = arg.startsWith("g_") ? page.commonObjs : page.objs;
		const img = await new Promise((resolve) => {
			const timer = setTimeout(() => resolve(null), Number(objectTimeoutMs));
			store.get(arg, (o) => { clearTimeout(timer); resolve(o); });
		});
		// pdf.js warns and hands back nothing for an image it could not decode.
		if (!img) fail("pdf image did not decode");
		return [img];
	}
	if (Array.isArray(arg)) return arg.filter((a) => a && typeof a === "object");
	if (arg && typeof arg === "object") return [arg];
	fail("pdf image operator without an image");
};
// pdf.js's 1-bit layout: rows padded to a byte, most significant bit first, a set bit is white.
const unpackOneBit = (data, width, height) => {
	const rowBytes = Math.ceil(width / 8);
	const out = new Uint8Array(width * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			out[y * width + x] = data[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7)) ? 255 : 0;
	return out;
};
const png = (img) => {
	const { data, width, height } = img;
	if (!data || !width || !height) fail("pdf image without pixel data");
	if (width * height > Number(maxPixels)) fail("pdf image too large");
	const px = width * height;
	let raw, channels;
	if (data.length === px * 4) [raw, channels] = [data, 4];
	else if (data.length === px * 3) [raw, channels] = [data, 3];
	else if (data.length === px) [raw, channels] = [data, 1];
	else if (data.length === Math.ceil(width / 8) * height) [raw, channels] = [unpackOneBit(data, width, height), 1];
	else fail("pdf image in an unknown pixel layout");
	return sharp(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength), { raw: { width, height, channels } }).png().toBuffer();
};
(async () => {
	const { OPS } = await getResolvedPDFJS();
	const imageOps = new Set(Object.entries(OPS)
		.filter(([name]) => /Image/.test(name) && name !== "paintSolidColorImageMask").map(([, code]) => code));
	let pdf;
	try { pdf = await getDocumentProxy(await input()); } catch { fail("pdf did not open"); }
	if (pdf.numPages > Number(maxPages)) fail("pdf has " + pdf.numPages + " pages", pdf.numPages);
	for (let p = 1; p <= pdf.numPages; p++) {
		const page = await pdf.getPage(p);
		const ops = await page.getOperatorList();
		for (let i = 0; i < ops.fnArray.length; i++) {
			if (!imageOps.has(ops.fnArray[i])) continue;
			for (const img of await imagesFor(ops.argsArray[i] && ops.argsArray[i][0], page)) await write(await png(img));
		}
		page.cleanup();
	}
	await pdf.cleanup();
})().catch((e) => fail(String((e && e.message) || e).slice(0, 200)));
`;
