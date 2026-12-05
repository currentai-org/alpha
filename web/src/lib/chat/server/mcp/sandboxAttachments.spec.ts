import { describe, expect, it, vi } from "vitest";
import type { NativeToolKit, StreamedToolCall } from "$lib/chat/server/endpoints/types";
import type { TurnAttachment } from "$lib/chat/server/chat/prepareTurnMedia";
import type { McpServerConfig } from "./servers";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { placements, withSandboxAttachments, ATTACHMENT_MAX_BYTES, ATTACHMENT_TOTAL_MAX_BYTES } = await import("./sandboxAttachments");
const { withSandboxFiles } = await import("./sandboxFiles");

const server: McpServerConfig = {
	name: "sandbox",
	url: "https://agent.test/mcp/",
	headers: { authorization: "Bearer t", "x-agent-session": "conv-1" },
	origin: "https://agent.test",
	fetch: async () => new Response(null, { status: 500 }),
};

const file = (name: string, text: string, sha = name): TurnAttachment => ({
	sha,
	name,
	mime: "text/csv",
	base64: Buffer.from(text).toString("base64"),
});
/** A file of `bytes` bytes without building one: placements reads only the base64's length. */
const sized = (name: string, bytes: number): TurnAttachment => ({ sha: name, name, mime: "application/octet-stream", base64: "A".repeat(Math.ceil(bytes / 3) * 4) });

/** The conversation's workspace as the sandbox service keeps it: list_files prints it, put_file adds to it. */
function workspace(initial: Record<string, string> = {}) {
	const files = new Map(Object.entries(initial));
	const calls: string[] = [];
	const connect = vi.fn(async () => ({
		tools: [],
		openaiTools: [],
		close: async () => {},
		call: async (name: string, args: Record<string, unknown>) => {
			calls.push(name === "put_file" ? `put_file ${String(args.path)}` : name);
			if (name === "list_files") {
				const text = files.size ? [...files].map(([p, s]) => `${p} (${Buffer.byteLength(s)} bytes)`).join("\n") : "The workspace is empty.";
				return { kind: "text" as const, text };
			}
			if (name === "put_file") {
				files.set(String(args.path), Buffer.from(String(args.content_base64), "base64").toString());
				return { kind: "text" as const, text: "put" };
			}
			return { kind: "error" as const, text: "unexpected" };
		},
	}));
	return { files, calls, connect };
}

const kitOver = (run: (c: StreamedToolCall) => void = () => {}): NativeToolKit => ({
	label: "mcp",
	definitions: ["sandbox__run_code", "sandbox__put_file", "web_search"].map((name) => ({
		type: "function" as const,
		function: { name, description: name, parameters: {} },
	})),
	run: async (c) => {
		run(c);
		return { content: `ran ${c.name}` };
	},
});

const callOf = (id: string, name: string, args: object = {}): StreamedToolCall => ({ id, name, arguments: JSON.stringify(args) });

describe("placements", () => {
	it("puts each file under attachments/ by its own name, numbering a second file of the same name", () => {
		expect(placements([file("sales.csv", "a"), file("sales.csv", "b", "other"), file("notes", "c"), file("notes", "d", "n2")]).map((p) => p.path)).toEqual([
			"attachments/sales.csv",
			"attachments/sales-2.csv",
			"attachments/notes",
			"attachments/notes-2",
		]);
	});

	it("keeps a file name from climbing out of attachments/", () => {
		expect(placements([file("../../etc/passwd", "x"), file("C:\\Users\\me\\q3.xlsx", "y"), file("..", "z"), file("a\nb.csv", "w")]).map((p) => p.path)).toEqual([
			"attachments/passwd",
			"attachments/q3.xlsx",
			"attachments/attachment",
			"attachments/ab.csv",
		]);
	});

	it("leaves out a file over the per-file cap, and past the total keeps the newest", () => {
		const big = sized("big.bin", ATTACHMENT_MAX_BYTES + 3);
		const quarter = (n: string) => sized(n, ATTACHMENT_TOTAL_MAX_BYTES / 4 - 3);
		const kept = placements([quarter("oldest"), big, quarter("b"), quarter("c"), quarter("d"), quarter("newest")]).map((p) => p.path);
		expect(kept).toEqual(["attachments/b", "attachments/c", "attachments/d", "attachments/newest"]);
	});
});

describe("withSandboxAttachments", () => {
	it("places the attachments that are not there yet before the first sandbox call, once per turn", async () => {
		const ws = workspace({ "attachments/old.csv": "changed by the code" });
		const ran: string[] = [];
		const kit = withSandboxAttachments(kitOver((c) => ran.push(c.name)), server, () => [file("old.csv", "a,b"), file("sales.csv", "day,amount\nmon,3\n")], {
			connect: ws.connect as never,
		});
		await kit.run(callOf("c1", "web_search"));
		expect(ws.connect, "a call to another tool places nothing").not.toHaveBeenCalled();
		await kit.run(callOf("c2", "sandbox__run_code", { code: "print(1)" }));
		await kit.run(callOf("c3", "sandbox__run_code", { code: "print(2)" }));
		expect(ws.calls).toEqual(["list_files", "put_file attachments/sales.csv"]);
		expect(ws.files.get("attachments/sales.csv")).toBe("day,amount\nmon,3\n");
		expect(ws.files.get("attachments/old.csv"), "a file the code may have changed is left alone").toBe("changed by the code");
		expect(ran).toEqual(["web_search", "sandbox__run_code", "sandbox__run_code"]);
	});

	it("never offers put_file to the model, and refuses it if the model names it anyway", async () => {
		const ws = workspace();
		const ran: string[] = [];
		const kit = withSandboxAttachments(kitOver((c) => ran.push(c.name)), server, () => [file("a.csv", "x")], { connect: ws.connect as never });
		expect(kit.definitions.map((d) => d.function.name)).toEqual(["sandbox__run_code", "web_search"]);
		const res = await kit.run(callOf("c1", "sandbox__put_file", { path: "x", content_base64: "eA==" }));
		expect(res.content).toContain("not offered");
		expect(ran).toEqual([]);
	});

	it("still runs the call when the sandbox cannot be reached to place the files", async () => {
		const connect = vi.fn(async () => {
			throw new Error("refused");
		});
		const kit = withSandboxAttachments(kitOver(), server, () => [file("a.csv", "x")], { connect: connect as never });
		expect((await kit.run(callOf("c1", "sandbox__run_code"))).content).toBe("ran sandbox__run_code");
	});

	it("does not reach the sandbox on a turn with nothing attached", async () => {
		const ws = workspace();
		const kit = withSandboxAttachments(kitOver(), server, () => [], { connect: ws.connect as never });
		await kit.run(callOf("c1", "sandbox__run_code"));
		expect(ws.connect).not.toHaveBeenCalled();
	});

	it("places the files before the hand-back's first listing, so they never come back as files the turn wrote", async () => {
		const ws = workspace();
		const inner = kitOver((c) => {
			if (c.id === "c1") ws.files.set("summary.csv", "total,3");
		});
		const read = vi.fn(async (p: string) => new TextEncoder().encode(ws.files.get(p) ?? ""));
		// The order turnKit composes them in: the hand-back inside, the attachments around it.
		const kit = withSandboxAttachments(withSandboxFiles(inner, server, "conv-1", { connect: ws.connect as never, read }), server, () => [file("sales.csv", "day,amount")], {
			connect: ws.connect as never,
		});
		await kit.run(callOf("c1", "sandbox__run_code", { code: "..." }));
		const back = await kit.handBack?.();
		expect(back?.map((f) => f.agentPath)).toEqual(["summary.csv"]);
	});
});
