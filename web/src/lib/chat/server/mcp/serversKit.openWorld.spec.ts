// A read-only MCP tool runs without the confirmation card only when its server also marks it closed-world
// (`openWorldHint: false`). One marked only `readOnlyHint: true` takes the spec's default of open world, so the
// person sees the card first and, declining, the server is never called. Run through the real SDK client
// against a fixture server answered in process; `connect` is counted, so "did not run" is read off whether
// the server was reached.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./operatorServerList", () => ({ readOperatorServerList: async () => ({ servers: [], editedBy: "", editedAt: "" }) }));
vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: () => true,
	ensureFlagsPolled: async () => {},
}));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));

const { fixtureFetch } = await import("./e2eStub");
const { originScopedFetch } = await import("./servers");
const { connectServer, listServerTools, resetServerToolsCache } = await import("./serverTools");
const { mcpServersKit } = await import("./serversKit");
const { fakeConfirm } = await import("./testFixtures");
type McpFixture = import("./e2eStub").McpFixture;

afterEach(() => resetServerToolsCache());

const URL_ = "https://open-world.e2e.invalid/mcp";
const schema = { type: "object", properties: { q: { type: "string" } } };
const FIXTURE: McpFixture = {
	serverName: "lookup",
	tools: [
		{ name: "web_lookup", description: "Look something up", inputSchema: schema, annotations: { readOnlyHint: true } },
		{
			name: "local_lookup",
			description: "Look up a row here",
			inputSchema: schema,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
	],
	call: (name) => ({ content: [{ type: "text", text: `${name} answered` }] }),
};

async function kitWith(answer: string) {
	const origin = new URL(URL_).origin;
	const servers = [{ name: "lookup", url: URL_, headers: {}, origin, fetch: originScopedFetch(origin, fixtureFetch(FIXTURE)) }];
	const tools = await listServerTools(servers);
	const confirm = fakeConfirm(() => answer);
	let connects = 0;
	const kit = mcpServersKit({
		tools,
		servers,
		confirm,
		connect: (s, ms) => {
			connects++;
			return connectServer(s, ms);
		},
		sleep: async () => {},
	});
	return { kit, confirm, connects: () => connects };
}

const call = (id: string, name: string) => ({ id, name, arguments: JSON.stringify({ q: "x" }) });

describe("a read-only MCP tool and the confirmation card", () => {
	it("shows the card for a tool marked read-only but not closed-world, and never calls it when the person declines", async () => {
		const { kit, confirm, connects } = await kitWith("decline");
		const c = call("o1", "lookup__web_lookup");
		const frames = [];
		for await (const f of kit.beforeRun([c])) frames.push(f);
		expect(frames.some((f) => f.agentConfirm)).toBe(true);
		const res = await kit.run(c);
		expect(confirm.opened).toEqual(["web_lookup"]);
		expect(res.mcpCall?.outcome).toBe("declined");
		expect(connects()).toBe(0);
	});

	it("runs a tool marked read-only and closed-world with no card", async () => {
		const { kit, confirm, connects } = await kitWith("decline");
		const c = call("o2", "lookup__local_lookup");
		const frames = [];
		for await (const f of kit.beforeRun([c])) frames.push(f);
		expect(frames).toEqual([]);
		const res = await kit.run(c);
		expect(confirm.opened).toEqual([]);
		expect(res.mcpCall?.outcome).toBe("ok");
		expect(res.content).toContain("local_lookup answered");
		expect(connects()).toBe(1);
	});
});
