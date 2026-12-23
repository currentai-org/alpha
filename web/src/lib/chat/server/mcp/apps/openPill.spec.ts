// Opening an app from its pill, against plugins answering in-process through the real MCP client. "Did it run"
// is read off the plugin itself, since our own account of it is the thing under test.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
const settings = vi.hoisted(() => ({ row: undefined as object | undefined }));
vi.mock("$lib/chat/server/database", () => ({ collections: { settings: { findOne: async () => settings.row } } }));
vi.mock("../operatorServerList", () => ({ readOperatorServerList: async () => ({ servers: [] }) }));
const own = vi.hoisted(() => ({ servers: [] as unknown[] }));
vi.mock("../userServers", () => ({ userMcpServersFor: async () => own.servers }));
vi.mock("$lib/chat/server/models", () => ({ defaultModel: undefined, models: [] }));
vi.mock("./config", () => ({ mcpAppsFor: () => ({ sandboxOrigin: "https://apps.example.org" }), SANDBOX_PATH: "/chat/api/mcp-apps/sandbox" }));

const { originScopedFetch } = await import("../servers");
const { resetServerToolsCache } = await import("../serverTools");
const { grantKey } = await import("./choices");
const { listPills, openPill, pillsFrom } = await import("./pills");
const { listServerTools } = await import("../serverTools");
const { sessionMeterServer } = await import("./meterServer");
const { CHAT_DATA_FIELDS, CHAT_DATA_META_KEY } = await import("$lib/chat/mcpApps/chatData");
const { METER_FN_NAME } = await import("$lib/chat/mcpApps/pillRules");
type McpServerConfig = import("../servers").McpServerConfig;
type OpenDeps = import("./pills").OpenDeps;

const calls: { server: string; tool: string }[] = [];
const methods: string[] = [];
const none = { type: "object", properties: {} };
const reads = { readOnlyHint: true, openWorldHint: false };
const ui = { ui: { resourceUri: "ui://plugin/app.html" }, [CHAT_DATA_META_KEY]: [...CHAT_DATA_FIELDS, "chat.messages"] };
const TOOLS = [
	{ name: "show", inputSchema: none, annotations: reads, _meta: ui },
	{ name: "change", inputSchema: none, annotations: { readOnlyHint: false }, _meta: ui },
	{ name: "lookup", inputSchema: { ...none, required: ["topic"] }, annotations: reads, _meta: ui },
	{ name: "plain", inputSchema: none, annotations: reads },
];

function plugin(name: string, resource: object = { mimeType: "text/html;profile=mcp-app", text: "<p>app</p>" }): McpServerConfig {
	const url = `https://${name}.example.org/mcp`;
	const origin = new URL(url).origin;
	return {
		name,
		url,
		headers: {},
		origin,
		fetch: originScopedFetch(origin, async (_url, init) => {
			if (init?.method !== "POST") return new Response(null, { status: 405 });
			const { id, method, params } = JSON.parse(String(init.body)) as { id?: number; method: string; params: { name: string; uri: string; protocolVersion: string } };
			if (id === undefined) return new Response(null, { status: 202 });
			methods.push(method);
			if (method === "tools/call") calls.push({ server: name, tool: params.name });
			const result = {
				initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name, version: "1" } },
				"tools/list": { tools: TOOLS },
				"tools/call": { content: [{ type: "text", text: "ran" }], structuredContent: { from: name } },
				"resources/read": { contents: [{ uri: params?.uri, ...resource }] },
			}[method];
			return Response.json(result ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } });
		}),
	};
}

const notes = plugin("notes");
const chosen = { notes__show: true, notes__change: true, notes__lookup: true };
const deps = (over: Partial<OpenDeps> = {}): OpenDeps => ({
	servers: [sessionMeterServer({ namesSwitzerland: false }), notes],
	choices: { pills: chosen, grants: {} },
	policies: {},
	sandboxOrigin: "https://apps.example.org",
	...over,
});
const yes = () => {
	const unused = new Set(["card-1"]);
	return { open: vi.fn(async () => "card-1"), take: vi.fn(async (id: string) => unused.delete(id)) };
};

beforeEach(() => {
	calls.length = 0;
	methods.length = 0;
	resetServerToolsCache();
});

describe("which plugins get a pill", () => {
	const names = async (choices = {}, policies = {}) =>
		pillsFrom(await listServerTools(deps().servers), { pills: choices, grants: {} }, policies).map((p) => p.fnName);

	it("is none until the person chooses one; Alpha's own meter alone starts with its pill", async () => {
		expect(await names()).toEqual([METER_FN_NAME]);
	});
	it("is none for a tool without a UI, or one the person turned off", async () => {
		expect(await names({ notes__plain: true, notes__show: true }, { notes__show: "block" })).toEqual([METER_FN_NAME]);
	});
	it("lets the person take the meter's pill away", async () => {
		expect(await names({ [METER_FN_NAME]: false })).toEqual([]);
	});
});

describe("listing the pills, which every chat page does as it opens", () => {
	it("asks each plugin what tools it has and runs none of them, even one that is always allowed", async () => {
		own.servers = [notes];
		settings.row = { mcpAppPills: chosen, mcpToolPolicies: { notes__show: "allow", notes__change: "allow" } };
		const pills = await listPills({ sessionId: "a-session" } as unknown as App.Locals);
		expect(pills.map((p) => p.fnName)).toEqual([METER_FN_NAME, "notes__show", "notes__change", "notes__lookup"]);
		expect(methods).toContain("tools/list");
		expect(methods).not.toContain("resources/read");
		expect(calls).toEqual([]);
	});
});

describe("opening an app", () => {
	it("calls a reading tool and returns its page, its result and a frame on the sandbox origin", async () => {
		const out = await openPill({ fnName: "notes__show" }, deps());
		expect(out).toMatchObject({ ok: true, response: { status: "open", html: "<p>app</p>", call: { result: { structuredContent: { from: "notes" } } } } });
		expect(out.ok && out.response.status === "open" && new URL(out.response.sandboxUrl).origin).toBe("https://apps.example.org");
		expect(calls).toEqual([{ server: "notes", tool: "show" }]);
	});
	it("runs nothing for a tool the person gave no pill, or turned off", async () => {
		expect(await openPill({ fnName: "notes__show" }, deps({ choices: { pills: {}, grants: {} } }))).toEqual({ ok: false, reason: "unavailable" });
		expect(await openPill({ fnName: "notes__show" }, deps({ policies: { notes__show: "block" } }))).toEqual({ ok: false, reason: "unavailable" });
		expect(calls).toEqual([]);
	});
	it("opens a tool with required inputs without calling it", async () => {
		const out = await openPill({ fnName: "notes__lookup" }, deps());
		expect(out).toMatchObject({ ok: true, response: { status: "open" } });
		expect(out.ok && "call" in out.response).toBe(false);
		expect(calls).toEqual([]);
	});
	it.each([
		["a page that is not an MCP App", { mimeType: "text/html", text: "<p>x</p>" }],
		["an empty page", { mimeType: "text/html;profile=mcp-app" }],
	])("does not call the tool for %s", async (_what, resource) => {
		expect(await openPill({ fnName: "notes__show" }, deps({ servers: [plugin("notes", resource)] }))).toEqual({ ok: false, reason: "failed" });
		expect(calls).toEqual([]);
	});
});

describe("a tool that may change something", () => {
	it("asks first and does not run on the click alone", async () => {
		const confirm = yes();
		const out = await openPill({ fnName: "notes__change" }, deps({ confirm }));
		expect(out).toMatchObject({ ok: true, response: { status: "confirm", confirmId: "card-1" } });
		expect(calls).toEqual([]);
	});
	it("runs once for one yes, and not again on the same one", async () => {
		const confirm = yes();
		expect(await openPill({ fnName: "notes__change", confirmId: "card-1" }, deps({ confirm }))).toMatchObject({ ok: true, response: { status: "open" } });
		expect(await openPill({ fnName: "notes__change", confirmId: "card-1" }, deps({ confirm }))).toEqual({ ok: false, reason: "not_allowed" });
		expect(calls).toEqual([{ server: "notes", tool: "change" }]);
		expect(confirm.take).toHaveBeenCalledWith("card-1", { server: "notes", tool: "change" });
	});
	it("does not run on a made-up yes, or with no conversation to ask in", async () => {
		expect(await openPill({ fnName: "notes__change", confirmId: "made-up" }, deps({ confirm: yes() }))).toEqual({ ok: false, reason: "not_allowed" });
		expect(await openPill({ fnName: "notes__change", confirmId: "card-1" }, deps())).toEqual({ ok: false, reason: "needs_conversation" });
		expect(calls).toEqual([]);
	});
	it("runs without asking only when the person always allows it", async () => {
		const confirm = yes();
		await openPill({ fnName: "notes__change" }, deps({ confirm, policies: { notes__change: "allow" } }));
		expect(confirm.open).not.toHaveBeenCalled();
		expect(calls).toHaveLength(1);
	});
});

describe("chat data", () => {
	const fields = async (fnName: string, over: Partial<OpenDeps> = {}) => {
		const out = await openPill({ fnName }, deps(over));
		return out.ok && out.response.status === "open" ? out.response.fields : undefined;
	};
	it("reaches the meter by Alpha's own configuration, and a plugin that asks for the same only with a grant", async () => {
		expect(await fields(METER_FN_NAME)).toEqual([...CHAT_DATA_FIELDS]);
		expect(await fields("notes__show")).toEqual([]);
		const grants = { [grantKey(notes)]: ["usage.time" as const] };
		expect(await fields("notes__show", { choices: { pills: chosen, grants } })).toEqual(["usage.time"]);
	});
	it("does not follow a server's name to another address", async () => {
		const grants = { [grantKey({ name: "notes", url: "https://elsewhere.example.org/mcp" })]: ["usage.time" as const] };
		expect(await fields("notes__show", { choices: { pills: chosen, grants } })).toEqual([]);
	});
});

describe("the session meter's page", () => {
	it("carries its own fonts and icons and names no address to load anything from, since its policy allows none", async () => {
		const out = await openPill({ fnName: METER_FN_NAME }, deps());
		if (!out.ok || out.response.status !== "open") throw new Error("the meter did not open");
		const { html, csp } = out.response;
		expect(csp).toEqual({});
		expect(html.match(/url\("?data:font\/woff2;base64,/g)).toHaveLength(2);
		expect(html.match(/url\(\s*["']?(?!["']?data:)[^)]*/g)).toBeNull();
		expect(html).toContain("<svg ");
	});
	it("shares none of that with a plugin, whose page is passed on as it came", async () => {
		const out = await openPill({ fnName: "notes__show" }, deps());
		expect(out.ok && out.response.status === "open" && out.response.html).toBe("<p>app</p>");
	});
});

describe("the session meter's server", () => {
	it("is never offered to the model, and returns no usage figure", async () => {
		const [tool] = await listServerTools([sessionMeterServer({ namesSwitzerland: true })]);
		expect(tool.app?.forModel).toBe(false);
		const out = await openPill({ fnName: METER_FN_NAME }, deps({ servers: [sessionMeterServer({ namesSwitzerland: true })] }));
		expect(out.ok && out.response.status === "open" && out.response.call?.result.structuredContent).toEqual({ namesSwitzerland: true });
	});
});
