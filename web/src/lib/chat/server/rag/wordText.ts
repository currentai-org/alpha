// The text of a .docx, read by mammoth in a Node process of its own. mammoth parses synchronously and a few KB
// can unpack to hundreds of MB, so inside the server one file could hold every other request or end the process.
// A worker thread would not do: V8 aborts the whole process when some allocations in a worker fail.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";

/** What the parse may hold on the V8 heap. A document of 250,000 words fits. */
const HEAP_MB = 256;
/** What the archive's parts may unpack to. Buffers are held outside the heap, so HEAP_MB does not count them. */
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const TOO_LARGE_EXIT = 3;

/** The file cannot be read within the limits above. */
export class WordFileTooLargeError extends Error {}

/** The file was not read within the time its read was given. */
export class WordFileTimeoutError extends Error {}

/**
 * What the child runs, passed as text so that the built server needs no extra file beside it. Arguments: where
 * mammoth is, the unpacked limit, the characters to keep. The parts are unpacked a chunk at a time and counted
 * as they come out, because the size an archive declares may be false; jszip is the copy mammoth reads with.
 */
const CHILD = `
const [mammothPath, maxUnpacked, maxChars] = process.argv.slice(1);
const JSZip = require("node:module").createRequire(mammothPath)("jszip");
const { Readable } = require("node:stream");
(async () => {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	const buffer = Buffer.concat(chunks);
	let unpacked = 0;
	for (const part of Object.values((await JSZip.loadAsync(buffer)).files)) {
		if (part.dir) continue;
		for await (const chunk of new Readable().wrap(part.nodeStream())) {
			unpacked += chunk.length;
			if (unpacked > Number(maxUnpacked)) process.exit(${TOO_LARGE_EXIT});
		}
	}
	const { value } = await require(mammothPath).extractRawText({ buffer });
	process.stdout.write(value.trim().slice(0, Number(maxChars)));
})();
`;

function runChild(bytes: Uint8Array, maxChars: number, signal: AbortSignal): Promise<string> {
	const mammothPath = createRequire(import.meta.url).resolve("mammoth");
	return new Promise((resolve, reject) => {
		const child = execFile(
			process.execPath,
			[`--max-old-space-size=${HEAP_MB}`, "-e", CHILD, mammothPath, String(MAX_UNPACKED_BYTES), String(maxChars)],
			// No environment: the server's holds its secrets, and the child needs none of it.
			{ env: {}, signal, killSignal: "SIGKILL", maxBuffer: maxChars * 4 },
			(error, stdout) => {
				if (!error) return resolve(stdout);
				// Out of heap, V8 aborts the child: SIGABRT, or 134 where a shell reports it.
				const tooLarge = error.code === TOO_LARGE_EXIT || error.code === 134 || error.signal === "SIGABRT";
				reject(tooLarge ? new WordFileTooLargeError() : error);
			}
		);
		// A child that stops before it has read the whole file closes the pipe; the callback above says why.
		child.stdin?.on("error", () => {});
		child.stdin?.end(bytes);
	});
}

let last: Promise<unknown> = Promise.resolve();

/**
 * The document's text, at most `maxChars` of it. One file is read at a time, so many sent together cannot
 * start many children. `timeoutMs` starts when this file's turn comes, so time spent waiting behind other
 * files, someone else's included, is not counted against it.
 */
export async function wordText(bytes: Uint8Array, maxChars: number, timeoutMs: number): Promise<string> {
	// The hosted build ships only the packages it sees imported, and a path handed to a child is not seen.
	await import("mammoth");
	const turn = last.then(async () => {
		const signal = AbortSignal.timeout(timeoutMs);
		try {
			return await runChild(bytes, maxChars, signal);
		} catch (e) {
			throw signal.aborted && !(e instanceof WordFileTooLargeError) ? new WordFileTimeoutError() : e;
		}
	});
	last = turn.catch(() => {});
	return turn;
}
