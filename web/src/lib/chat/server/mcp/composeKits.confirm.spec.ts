// A person with a saved skill gets two kits on a turn: their connected tools, then load_skill over them
// (textGeneration/native.ts). The second kit asks nothing before its calls, and the first must still ask.
import { describe, expect, it, vi } from "vitest";
import type { NativeToolKit, StreamedToolCall } from "../endpoints/types";

const runMcpTool = vi.hoisted(() => vi.fn(async () => ({ ok: true as const, result: "written" })));
vi.mock("./executor", async (importOriginal) => ({
	...(await importOriginal<typeof import("./executor")>()),
	runMcpTool,
}));

const { composeKits, mcpServersKit } = await import("./serversKit");
type KitOptions = Parameters<typeof mcpServersKit>[0];

const server: KitOptions["servers"][number] = {
	name: "files",
	url: "https://files.example.test/mcp",
	headers: {},
	origin: "https://files.example.test",
	fetch,
};
const write: KitOptions["tools"][number] = {
	server: "files",
	tool: "write",
	fnName: "files__write",
	sha256: "",
	definition: { type: "function", function: { name: "files__write", description: "", parameters: {} } },
};
const CALL: StreamedToolCall = { id: "c1", name: "files__write", arguments: '{"path":"a.txt"}' };
const skills: NativeToolKit = {
	label: "skills",
	definitions: [{ type: "function", function: { name: "load_skill", description: "", parameters: {} } }],
	run: async () => ({ content: "instructions" }),
};

function connected(answer: "accept" | "decline") {
	const open = vi.fn(async () => "confirm-1");
	const kit = mcpServersKit({
		tools: [write],
		servers: [server],
		confirm: { open, read: async () => answer, expire: async () => true },
		connect: async () => ({ close: async () => undefined }) as never,
	});
	return { kit, open };
}

async function turn(kit: NativeToolKit) {
	const cards = [];
	for await (const shown of kit.beforeRun?.([CALL]) ?? []) cards.push(shown);
	return { cards, result: await kit.run(CALL) };
}

describe("composeKits keeps the first kit's confirmation card when the second kit asks nothing", () => {
	it("shows the card, and the call the person allowed runs", async () => {
		runMcpTool.mockClear();
		const { kit, open } = connected("accept");
		const { cards, result } = await turn(composeKits(kit, skills));
		expect(open).toHaveBeenCalledTimes(1);
		expect(cards[0]).toHaveProperty("agentConfirm");
		expect(result.mcpCall?.outcome).toBe("ok");
		expect(runMcpTool).toHaveBeenCalledTimes(1);
	});

	it("does not run the call the person declined", async () => {
		runMcpTool.mockClear();
		const { kit } = connected("decline");
		const { result } = await turn(composeKits(kit, skills));
		expect(result.mcpCall?.outcome).toBe("declined");
		expect(runMcpTool).not.toHaveBeenCalled();
	});

	it("asks each kit only about its own calls", async () => {
		const asked: Record<string, string[]> = {};
		const asking = (name: string): NativeToolKit => ({
			...skills,
			definitions: [{ type: "function", function: { name, description: "", parameters: {} } }],
			async *beforeRun(calls) {
				asked[name] = calls.map((c) => c.name);
				yield {};
			},
		});
		const both = composeKits(asking("first"), asking("second"));
		for await (const _ of both.beforeRun!([
			{ id: "1", name: "first", arguments: "{}" },
			{ id: "2", name: "second", arguments: "{}" },
		]))
			void _;
		expect(asked).toEqual({ first: ["first"], second: ["second"] });
	});

	it("keeps a resumed task's earlier rounds", () => {
		const pausedRounds = { messages: [], round: 2 };
		expect(composeKits({ ...skills, pausedRounds }, skills).pausedRounds).toBe(pausedRounds);
	});
});
