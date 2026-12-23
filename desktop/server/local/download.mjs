// Downloads one pinned file. It can stop at any byte and carry on later, and nothing takes its final name until
// its checksum matches.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";

/** No data for this long counts as a lost connection. */
const STALLED_MS = 30_000;
/** Lost connections in a row, with no new data between them, before giving up. */
const TRIES = 5;

export class DownloadError extends Error {
	/** @param {"network" | "disk" | "damaged"} problem */
	constructor(problem, cause) {
		super(`download: ${problem}`, { cause });
		this.problem = problem;
	}
}

const partial = (file) => `${file}.part`;
export const sizeOf = (file) => stat(file).then((s) => s.size, () => 0);
/** Bytes already downloaded towards `file`, finished or not. */
export const downloaded = async (file) => (await sizeOf(file)) || sizeOf(partial(file));
export const discard = (file) => Promise.all([rm(file, { force: true }), rm(partial(file), { force: true })]);

async function hashSoFar(file, hash, signal) {
	for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
}

const onDisk = (err) => ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EIO"].includes(err?.code);

/** One connection's worth. Returns how many bytes it added; throws when the connection could not be used. */
async function take({ url, bytes, from, handle, signal, onBytes, fetch, stalledMs }) {
	const stall = new AbortController();
	let timer = setTimeout(() => stall.abort(), stalledMs);
	const either = AbortSignal.any([signal, stall.signal]);
	let at = from;
	try {
		const res = await fetch(url, { headers: from ? { range: `bytes=${from}-` } : {}, signal: either });
		const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
		const whole = res.status === 200;
		if (!whole && !(res.status === 206 && Number(range?.[1]) === from && Number(range?.[2]) === bytes)) {
			throw new Error(`answered ${res.status}`);
		}
		// A server that ignores the range sends the file from its start; what is here already is skipped.
		let skip = whole ? from : 0;
		for await (let chunk of res.body) {
			clearTimeout(timer);
			timer = setTimeout(() => stall.abort(), stalledMs);
			if (skip) {
				const cut = Math.min(skip, chunk.length);
				skip -= cut;
				chunk = chunk.subarray(cut);
			}
			if (!chunk.length) continue;
			if (at + chunk.length > bytes) throw new DownloadError("damaged");
			await handle.write(chunk);
			at += chunk.length;
			onBytes(chunk, at);
		}
	} finally {
		clearTimeout(timer);
	}
	return at - from;
}

/**
 * @param {{ url: string; file: string; bytes: number; sha256: string; signal: AbortSignal;
 *   onProgress?: (done: number) => void; fetch?: typeof globalThis.fetch; stalledMs?: number }} options
 */
export async function download({ url, file, bytes, sha256, signal, onProgress = () => {}, fetch = globalThis.fetch, stalledMs = STALLED_MS }) {
	if ((await sizeOf(file)) === bytes) return;
	const part = partial(file);
	if ((await sizeOf(part)) > bytes) await rm(part, { force: true });
	const hash = createHash("sha256");
	let done = await sizeOf(part);
	if (done) await hashSoFar(part, hash, signal);
	onProgress(done);

	let handle;
	try {
		handle = await open(part, "a", 0o600);
		for (let failures = 0; done < bytes; ) {
			signal.throwIfAborted();
			const before = done;
			let lost;
			try {
				await take({
					url, bytes, from: done, handle, signal, fetch, stalledMs,
					onBytes(chunk, at) {
						hash.update(chunk);
						done = at;
						onProgress(done);
					},
				});
			} catch (err) {
				if (signal.aborted || err instanceof DownloadError || onDisk(err)) throw err;
				lost = err;
			}
			if (done === bytes) break;
			failures = done > before ? 1 : failures + 1;
			if (failures >= TRIES) throw new DownloadError("network", lost);
			await new Promise((resolve) => setTimeout(resolve, Math.min(stalledMs, 500 * 2 ** failures)));
		}
	} catch (err) {
		signal.throwIfAborted();
		throw onDisk(err) ? new DownloadError("disk", err) : err;
	} finally {
		await handle?.close();
	}
	if (hash.digest("hex") !== sha256) {
		await rm(part, { force: true });
		throw new DownloadError("damaged");
	}
	await rename(part, file);
}
