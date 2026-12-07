// The files a person attached, placed in the conversation's sandbox workspace, so "analyse my spreadsheet"
// can run code on the spreadsheet. The turn already read every attachment back from storage
// (prepareTurnMedia's `attachments`), so it does this in code: before the turn's first sandbox call it
// lists attachments/ and puts each file that is not there yet through the sandbox service's `put_file`, a tool
// the model is never offered. A file already there is left alone, since the code may have changed it.
//
// The put goes to the same the sandbox service, with the same headers, as the sandbox's own calls, so the file
// lands in the workspace of the conversation and the identity that will read it.
import { logger } from "$lib/chat/server/logger";
import type { NativeToolKit } from "$lib/chat/server/endpoints/types";
import type { TurnAttachment } from "$lib/chat/server/chat/prepareTurnMedia";
import { connectServer, type Connect } from "./serverTools";
import { runMcpTool } from "./executor";
import type { McpServerConfig } from "./servers";
import { parseListing } from "./sandboxFiles";

export const ATTACHMENTS_DIR = "attachments";
/** The largest file placed: the sandbox service's own put cap (sandbox_mcp.py PUT_MAX_BYTES). */
export const ATTACHMENT_MAX_BYTES = 10 * 1000 * 1000;
/** The most placed for one conversation. Past it the newest files win. */
export const ATTACHMENT_TOTAL_MAX_BYTES = 40 * 1000 * 1000;
/** The tool chat calls itself. Never in the model's tool list. */
export const PUT_FILE_TOOL = "put_file";
const CALL_TIMEOUT_MS = 30_000;
/** A put's time grows with the file: the self-host docker backend writes it in 32 KiB exec calls. */
const PUT_MS_PER_MB = 10_000;

/** A file's place in the workspace: attachments/<name>. */
export type Placement = { path: string; base64: string; bytes: number };

/** One safe path segment from the person's file name: the last segment, control characters dropped, or
 *  "attachment" when nothing usable is left. */
export function safeName(name: string): string {
	const last = (name.split(/[\\/]/).pop() ?? "")
		.split("")
		.filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
		.join("")
		.trim();
	return !last || last === "." || last === ".." ? "attachment" : last.slice(0, 255);
}

/** Where each file goes: attachments/<name>, or <stem>-2<ext> and so on when two share a name. A file over
 *  ATTACHMENT_MAX_BYTES is left out, and past ATTACHMENT_TOTAL_MAX_BYTES older files give way to newer ones.
 *  Names are given in conversation order, so a file keeps its place from turn to turn. */
export function placements(files: readonly TurnAttachment[]): Placement[] {
	const taken = new Set<string>();
	const named = files.map((f) => {
		const name = safeName(f.name);
		const dot = name.lastIndexOf(".");
		const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
		let path = `${ATTACHMENTS_DIR}/${name}`;
		for (let n = 2; taken.has(path); n++) path = `${ATTACHMENTS_DIR}/${stem}-${n}${ext}`;
		taken.add(path);
		return { path, base64: f.base64, bytes: Buffer.byteLength(f.base64, "base64") };
	});
	const kept: Placement[] = [];
	let total = 0;
	for (let i = named.length - 1; i >= 0; i--) {
		const p = named[i];
		if (p.bytes > ATTACHMENT_MAX_BYTES || total + p.bytes > ATTACHMENT_TOTAL_MAX_BYTES) continue;
		total += p.bytes;
		kept.unshift(p);
	}
	return kept;
}

type Deps = { connect?: Connect };

/**
 * `kit` whose first call to `server` places the conversation's attachments first, and whose tool list
 * leaves out `put_file`. A failed placement is logged and the call runs anyway: the code then finds no
 * file and says so, which is better than no answer.
 */
export function withSandboxAttachments<K extends NativeToolKit>(
	kit: K,
	server: McpServerConfig,
	files: () => readonly TurnAttachment[],
	deps: Deps = {}
): K {
	const prefix = `${server.name}__`;
	const connect = deps.connect ?? connectServer;
	let placed: Promise<void> | undefined;

	const place = async (): Promise<void> => {
		const wanted = placements(files());
		if (wanted.length === 0) return;
		const started = Date.now();
		let put = 0;
		let bytes = 0;
		try {
			const conn = await connect(server, CALL_TIMEOUT_MS);
			try {
				const listed = await runMcpTool(conn, "list_files", {}, { timeoutMs: CALL_TIMEOUT_MS });
				const there = listed.ok === true ? parseListing(listed.result).files : new Map<string, number>();
				for (const p of wanted) {
					if (there.has(p.path)) continue;
					const res = await runMcpTool(conn, PUT_FILE_TOOL, { path: p.path, content_base64: p.base64 }, { timeoutMs: CALL_TIMEOUT_MS + Math.ceil(p.bytes / 1e6) * PUT_MS_PER_MB });
					if (res.ok !== true) {
						logger.warn({ leg: "sandbox-attachments", outcome: String(res.ok), bytes: p.bytes }, "[sandbox-attachments] an attachment was not placed");
						continue;
					}
					put++;
					bytes += p.bytes;
				}
			} finally {
				await conn.close().catch(() => {});
			}
		} catch (e) {
			logger.warn({ leg: "sandbox-attachments", err: e instanceof Error ? e.name : String(e), ms: Date.now() - started }, "[sandbox-attachments] could not reach the sandbox to place attachments");
			return;
		}
		logger.info({ leg: "sandbox-attachments", attached: wanted.length, placed: put, bytes, ms: Date.now() - started }, "[sandbox-attachments] attachments in the workspace");
	};

	return {
		...kit,
		definitions: kit.definitions.filter((d) => d.function.name !== `${prefix}${PUT_FILE_TOOL}`),
		async run(call) {
			if (call.name === `${prefix}${PUT_FILE_TOOL}`) {
				return { content: `${call.name} is not offered.` };
			}
			if (call.name.startsWith(prefix)) {
				placed ??= place();
				await placed;
			}
			return kit.run(call);
		},
	};
}
