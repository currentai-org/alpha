// Files a turn's sandbox calls wrote, handed back to the person. The model can write a CSV or draw a
// chart in the conversation's workspace, but the workspace is the sandbox service's, and nothing the
// model says in its answer gets the bytes out of it. So the turn does it in code: before the first call
// that can write, it lists the workspace; when the loop ends, it lists it again, reads each new or
// changed file through the sandbox service's artifact route, and gives the bytes to the tool loop, which saves
// them with the conversation and shows each as a file on the answer.
//
// Reads go to the same the sandbox service, with the same headers, as the sandbox's own MCP calls, so a file
// is fetched under the identity that wrote it and from the conversation's own workspace.
import { logger } from "$lib/chat/server/logger";
import type { HandedBackFile, NativeToolKit, StreamedToolCall } from "$lib/chat/server/endpoints/types";
import { connectServer, type Connect } from "./serverTools";
import { runMcpTool } from "./executor";
import type { McpServerConfig } from "./servers";

/** The sandbox tools that can leave a file behind. Reads never do. */
const WRITING_TOOLS = new Set(["write_file", "write_table", "run_code", "run_command"]);
/** The writing tools that name their file in a `path` argument, so a same-size rewrite is still handed back. */
const PATH_TOOLS = new Set(["write_file", "write_table"]);
/** The most files one turn hands back: the sandbox service's own artifact cap (AGENT_ARTIFACT_MAX_FILES). */
export const HAND_BACK_MAX_FILES = 20;
/** The largest file handed back: the sandbox service's download cap (AGENT_ARTIFACT_DOWNLOAD_MAX_BYTES). */
export const HAND_BACK_MAX_BYTES = 4 * 1024 * 1024;
/** The most one turn hands back in total, so a runaway loop cannot fill a person's My files at once. */
export const HAND_BACK_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const LIST_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 30_000;

/** A workspace listing: each file's path and size, and whether the listing named every file. */
export type Listing = { files: Map<string, number>; complete: boolean };

/** list_files's text ("path (N bytes)" per line, "…" past its limit) as a listing. */
export function parseListing(text: string): Listing {
	const files = new Map<string, number>();
	let complete = true;
	for (const line of text.split("\n")) {
		const t = line.trim();
		if (t === "…") complete = false;
		const m = /^(.+) \((\d+) bytes\)$/.exec(t);
		if (m) files.set(m[1], Number(m[2]));
	}
	return { files, complete };
}

/** Python's caches and tools' dot-directories (matplotlib's font cache lands in the workspace's HOME). */
function isHousekeeping(path: string): boolean {
	return path.split("/").some((seg) => seg.startsWith(".") || seg === "__pycache__");
}

/**
 * The files the turn produced: in the second listing and not in the first, or there at another size, or
 * named by a write_file or write_table call (which may rewrite a file at the same size). In listing order, at most
 * HAND_BACK_MAX_FILES.
 */
export function producedFiles(before: Listing, after: Listing, written: ReadonlySet<string>): string[] {
	const out: string[] = [];
	for (const [path, size] of after.files) {
		if (isHousekeeping(path)) continue;
		if (before.files.get(path) === size && !written.has(path)) continue;
		out.push(path);
		if (out.length >= HAND_BACK_MAX_FILES) break;
	}
	return out;
}

/** The path a write_file or write_table call names, normalized the way the listing prints it. */
function writtenPath(call: StreamedToolCall): string | undefined {
	try {
		const p = (JSON.parse(call.arguments || "{}") as { path?: unknown }).path;
		return typeof p === "string" && p.trim() ? p.trim().replace(/^\.\//, "") : undefined;
	} catch {
		return undefined;
	}
}

type Deps = {
	connect?: Connect;
	/** Reads one file's bytes, or undefined when the sandbox service has none to give. */
	read?: (agentPath: string) => Promise<Uint8Array | undefined>;
};

/**
 * `kit` with `handBack`: the files this turn's calls to `server` wrote. The first listing is taken just
 * before the first writing call, so a turn that only reads or searches costs nothing extra.
 */
export function withSandboxFiles<K extends NativeToolKit>(
	kit: K,
	server: McpServerConfig,
	conversationId: string,
	deps: Deps = {}
): K {
	const prefix = `${server.name}__`;
	const connect = deps.connect ?? connectServer;
	const read = deps.read ?? ((p: string) => readArtifact(server, conversationId, p));
	let before: Promise<Listing | undefined> | undefined;
	const written = new Set<string>();

	const list = async (): Promise<Listing | undefined> => {
		const started = Date.now();
		try {
			const conn = await connect(server, LIST_TIMEOUT_MS);
			try {
				const res = await runMcpTool(conn, "list_files", {}, { timeoutMs: LIST_TIMEOUT_MS });
				if (res.ok !== true) {
					logger.warn({ leg: "sandbox-files", outcome: String(res.ok), ms: Date.now() - started }, "[sandbox-files] listing the workspace failed");
					return undefined;
				}
				return parseListing(res.result);
			} finally {
				await conn.close().catch(() => {});
			}
		} catch (e) {
			logger.warn({ leg: "sandbox-files", err: e instanceof Error ? e.name : String(e), ms: Date.now() - started }, "[sandbox-files] could not reach the sandbox to list it");
			return undefined;
		}
	};

	return {
		...kit,
		async run(call) {
			const tool = call.name.startsWith(prefix) ? call.name.slice(prefix.length) : undefined;
			if (tool && WRITING_TOOLS.has(tool)) {
				// The calls run one after another (the sandbox kit is sequential), so the first writing call's
				// listing is taken before it starts.
				before ??= list();
				await before;
				if (PATH_TOOLS.has(tool)) {
					const p = writtenPath(call);
					if (p) written.add(p);
				}
			}
			return kit.run(call);
		},
		handBack: async (): Promise<HandedBackFile[]> => {
			if (!before) return [];
			const first = await before;
			// Taken once: a backup lane that finishes the loop does not hand the same files back again.
			before = undefined;
			if (!first) return [];
			const after = await list();
			if (!after) return [];
			const paths = producedFiles(first, after, written);
			written.clear();
			const out: HandedBackFile[] = [];
			let total = 0;
			for (const agentPath of paths) {
				const declared = after.files.get(agentPath) ?? 0;
				if (declared > HAND_BACK_MAX_BYTES || total + declared > HAND_BACK_MAX_TOTAL_BYTES) continue;
				const bytes = await read(agentPath).catch(() => undefined);
				if (!bytes || bytes.byteLength > HAND_BACK_MAX_BYTES || total + bytes.byteLength > HAND_BACK_MAX_TOTAL_BYTES) continue;
				total += bytes.byteLength;
				out.push({ agentPath, bytes });
			}
			logger.info(
				{ leg: "sandbox-files", produced: paths.length, handedBack: out.length, bytes: total, listingComplete: after.complete },
				"[sandbox-files] files the turn wrote"
			);
			return out;
		},
	};
}

/** One file from the sandbox service's artifact route for this conversation, under the sandbox's own headers. */
async function readArtifact(server: McpServerConfig, conversationId: string, agentPath: string): Promise<Uint8Array | undefined> {
	const encoded = agentPath.split("/").map(encodeURIComponent).join("/");
	const url = new URL(`/sessions/${encodeURIComponent(conversationId)}/artifacts/${encoded}`, server.url);
	const res = await server.fetch(url.href, { headers: server.headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
	if (!res.ok) {
		logger.warn({ leg: "sandbox-files", status: res.status }, "[sandbox-files] the sandbox service did not return a file the turn wrote");
		return undefined;
	}
	return new Uint8Array(await res.arrayBuffer());
}
