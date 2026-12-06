import { describe, expect, it, vi } from "vitest";
import type { NativeToolKit, StreamedToolCall } from "$lib/chat/server/endpoints/types";
import type { McpServerConfig } from "./servers";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { parseListing, producedFiles, withSandboxFiles, HAND_BACK_MAX_FILES } = await import("./sandboxFiles");

const server: McpServerConfig = {
	name: "sandbox",
	url: "https://agent.test/mcp/",
	headers: { authorization: "Bearer t", "x-agent-session": "conv-1" },
	origin: "https://agent.test",
	fetch: async () => new Response(null, { status: 500 }),
};

/** A workspace the kit's calls change: each call applies its own edit, and list_files prints it. */
function workspace(initial: Record<string, number>) {
	const files = new Map(Object.entries(initial));
	const listings: number[] = [];
	const connect = vi.fn(async () => ({
		tools: [],
		openaiTools: [],
		close: async () => {},
		call: async (name: string) => {
			listings.push(files.size);
			if (name !== "list_files") return { kind: "error" as const, text: "unexpected" };
			const text = files.size ? [...files].map(([p, s]) => `${p} (${s} bytes)`).join("\n") : "The workspace is empty.";
			return { kind: "text" as const, text };
		},
	}));
	return { files, listings, connect };
}

function kitOver(ws: ReturnType<typeof workspace>, edits: Record<string, (f: Map<string, number>) => void>): NativeToolKit {
	return {
		label: "mcp",
		definitions: [],
		sequentialTools: ["sandbox__run_code"],
		run: async (c: StreamedToolCall) => {
			edits[c.id]?.(ws.files);
			return { content: "ok" };
		},
	};
}

const callOf = (id: string, name: string, args: object = {}): StreamedToolCall => ({ id, name, arguments: JSON.stringify(args) });

describe("parseListing", () => {
	it("reads list_files's lines and notices a cut listing", () => {
		expect(parseListing("a.txt (3 bytes)\nsub dir/b c.png (1024 bytes)")).toEqual({
			files: new Map([["a.txt", 3], ["sub dir/b c.png", 1024]]),
			complete: true,
		});
		expect(parseListing("The workspace is empty.").files.size).toBe(0);
		expect(parseListing("a.txt (3 bytes)\n…").complete).toBe(false);
	});
});

describe("producedFiles", () => {
	const l = (o: Record<string, number>) => ({ files: new Map(Object.entries(o)), complete: true });
	it("hands back new and resized files and write_file's targets, never caches or untouched files", () => {
		const before = l({ "old.csv": 10, "same.txt": 4, "rewritten.md": 5 });
		const after = l({ "old.csv": 12, "same.txt": 4, "rewritten.md": 5, "chart.png": 900, ".cache/matplotlib/fontlist.json": 50, "x/__pycache__/y.pyc": 7 });
		expect(producedFiles(before, after, new Set(["rewritten.md"]))).toEqual(["old.csv", "rewritten.md", "chart.png"]);
	});
	it("stops at the per-turn cap", () => {
		const after = l(Object.fromEntries(Array.from({ length: HAND_BACK_MAX_FILES + 5 }, (_, i) => [`f${i}.txt`, 1])));
		expect(producedFiles(l({}), after, new Set())).toHaveLength(HAND_BACK_MAX_FILES);
	});
});

describe("withSandboxFiles", () => {
	it("lists before the first writing call and after the turn, and reads back what the turn wrote", async () => {
		const ws = workspace({ "kept.txt": 3 });
		const read = vi.fn(async (p: string) => new TextEncoder().encode(`bytes of ${p}`));
		const kit = withSandboxFiles(
			kitOver(ws, { c2: (f) => f.set("report.csv", 20), c3: (f) => f.set("chart.png", 40) }),
			server,
			"conv-1",
			{ connect: ws.connect as never, read }
		);
		await kit.run(callOf("c1", "sandbox__read_file", { path: "kept.txt" }));
		expect(ws.connect, "a read lists nothing").not.toHaveBeenCalled();
		await kit.run(callOf("c2", "sandbox__write_file", { path: "report.csv", content: "x" }));
		await kit.run(callOf("c3", "sandbox__run_code", { code: "plt.savefig('chart.png')" }));
		const back = await kit.handBack?.();
		expect(ws.connect).toHaveBeenCalledTimes(2);
		expect(back?.map((f) => f.agentPath)).toEqual(["report.csv", "chart.png"]);
		expect(new TextDecoder().decode(back?.[0].bytes)).toBe("bytes of report.csv");
		expect(await kit.handBack?.(), "a second hand-back gives nothing twice").toEqual([]);
	});

	it("hands back the table a write_table call saved, even when it rewrote a file at the same size", async () => {
		const ws = workspace({ "expenses.xlsx": 5000 });
		const read = vi.fn(async (p: string) => new TextEncoder().encode(`bytes of ${p}`));
		const kit = withSandboxFiles(kitOver(ws, {}), server, "conv-1", { connect: ws.connect as never, read });
		await kit.run(callOf("c1", "sandbox__write_table", { path: "./expenses.xlsx", columns: [{ name: "Net", type: "money" }], rows: [[1]] }));
		const back = await kit.handBack?.();
		expect(back?.map((f) => f.agentPath)).toEqual(["expenses.xlsx"]);
	});

	it("a turn with no writing call never lists and hands back nothing", async () => {
		const ws = workspace({});
		const kit = withSandboxFiles(kitOver(ws, {}), server, "conv-1", { connect: ws.connect as never });
		await kit.run(callOf("c1", "web_search", { q: "tides" }));
		expect(await kit.handBack?.()).toEqual([]);
		expect(ws.connect).not.toHaveBeenCalled();
	});

	it("skips a file the artifact route will not give and a file over the size cap", async () => {
		const ws = workspace({});
		const kit = withSandboxFiles(
			kitOver(ws, { c1: (f) => { f.set("gone.txt", 3); f.set("big.bin", 5 * 1024 * 1024); f.set("ok.txt", 2); } }),
			server,
			"conv-1",
			{ connect: ws.connect as never, read: async (p) => (p === "gone.txt" ? undefined : new Uint8Array(2)) }
		);
		await kit.run(callOf("c1", "sandbox__run_command", { command: "make" }));
		expect((await kit.handBack?.())?.map((f) => f.agentPath)).toEqual(["ok.txt"]);
	});

	it("reads a file from the sandbox service's artifact route for this conversation, with the sandbox's headers", async () => {
		const ws = workspace({});
		const seen: { url: string; headers?: HeadersInit }[] = [];
		const kit = withSandboxFiles(
			kitOver(ws, { c1: (f) => f.set("out dir/r.csv", 3) }),
			{ ...server, fetch: async (url, init) => { seen.push({ url: String(url), headers: init?.headers }); return new Response("a,b"); } },
			"conv-1",
			{ connect: ws.connect as never }
		);
		await kit.run(callOf("c1", "sandbox__write_file", { path: "out dir/r.csv", content: "a,b" }));
		const back = await kit.handBack?.();
		expect(seen[0].url).toBe("https://agent.test/sessions/conv-1/artifacts/out%20dir/r.csv");
		expect(seen[0].headers).toEqual(server.headers);
		expect(new TextDecoder().decode(back?.[0].bytes)).toBe("a,b");
	});
});
