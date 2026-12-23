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
const { appsFrom, isAppPage, listHousePills, listPills, openPill, pillsFrom } = await import("./pills");
const { listServerTools } = await import("../serverTools");
const { METER_SERVER_NAME, METER_TOOL, sessionMeterServer } = await import("./meterServer");
const { CHAT_DATA_FIELDS, CHAT_DATA_META_KEY } = await import("$lib/chat/mcpApps/chatData");
const METER_FN_NAME = `${METER_SERVER_NAME}__${METER_TOOL}`;
type McpServerConfig = import("../servers").McpServerConfig;
type OpenDeps = import("./pills").OpenDeps;

const calls: { server: string; tool: string; args?: unknown }[] = [];
const methods: string[] = [];
const none = { type: "object", properties: {} };
const reads = { readOnlyHint: true, openWorldHint: false };
const ui = { ui: { resourceUri: "ui://plugin/app.html" }, [CHAT_DATA_META_KEY]: [...CHAT_DATA_FIELDS, "chat.messages"] };
const TOOLS = [
	{ name: "show", inputSchema: none, annotations: reads, _meta: ui },
	{ name: "change", inputSchema: none, annotations: { readOnlyHint: false }, _meta: ui },
	{ name: "lookup", inputSchema: { ...none, required: ["topic"] }, annotations: reads, _meta: ui },
	{ name: "plain", inputSchema: none, annotations: reads },
	{ name: "refresh", inputSchema: none, annotations: reads, _meta: { ui: { resourceUri: "ui://plugin/app.html", visibility: ["app"] } } },
];
/** The least the spec asks of a server: a tool that names its UI, and the page behind it. */
const BARE = [{ name: "draw", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: "ui://plugin/app.html" } } }];

interface Has {
	tools?: object[];
	/** The page's entry in the resource list, for a server that lists it. */
	entry?: object;
	serverInfo?: object;
}
function plugin(name: string, resource: object = { mimeType: "text/html;profile=mcp-app", text: "<p>app</p>" }, has: Has = {}): McpServerConfig {
	const url = `https://${name}.example.org/mcp`;
	const origin = new URL(url).origin;
	return {
		name,
		url,
		headers: {},
		origin,
		fetch: originScopedFetch(origin, async (_url, init) => {
			if (init?.method !== "POST") return new Response(null, { status: 405 });
			const { id, method, params } = JSON.parse(String(init.body)) as { id?: number; method: string; params: { name: string; uri: string; arguments?: unknown } };
			if (id === undefined) return new Response(null, { status: 202 });
			methods.push(method);
			if (method === "tools/call") calls.push({ server: name, tool: params.name, ...(Object.keys(params.arguments ?? {}).length ? { args: params.arguments } : {}) });
			const result = {
				initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name, version: "1", ...has.serverInfo } },
				"tools/list": { tools: has.tools ?? TOOLS },
				"resources/list": has.entry && { resources: [{ uri: "ui://plugin/app.html", name: "app", ...has.entry }] },
				"tools/call": { content: [{ type: "text", text: "ran" }], structuredContent: { from: name } },
				"resources/read": { contents: [{ uri: params?.uri, ...resource }] },
			}[method];
			return Response.json(result ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } });
		}),
	};
}

const notes = plugin("notes");
const deps = (over: Partial<OpenDeps> = {}): OpenDeps => ({
	servers: [sessionMeterServer({ namesSwitzerland: false }), notes],
	choices: { pills: {}, grants: {} },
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
	const pills = async (servers: McpServerConfig[], choices: Record<string, boolean> | null = {}, policies = {}) =>
		pillsFrom(appsFrom(await listServerTools(servers), servers, policies), { pills: choices, grants: {} });
	const names = async (...of: Parameters<typeof pills>) => (await pills(...of)).map((p) => p.fnName);
	const all = [METER_FN_NAME, "notes__show", "notes__change", "notes__lookup"];

	it("is any that declares a UI, with nothing set up for it, Alpha's own among them", async () => {
		expect(await names(deps().servers)).toEqual(all);
		const [bare] = await pills([plugin("sketch", undefined, { tools: BARE })]);
		expect(bare).toEqual({ fnName: "sketch__draw", server: "sketch", tool: "draw", title: "draw", plugin: "sketch", needsInput: false, takesInput: false, asks: true, policy: "ask" });
	});
	it("is none for a tool without a UI, one its server keeps for the app itself, or one the person turned off", async () => {
		expect(await names([notes], {}, { notes__show: "block" })).toEqual(["notes__change", "notes__lookup"]);
	});
	it("is none the person hid, whoever made it, and none at all when their choices could not be read", async () => {
		expect(await names(deps().servers, { [METER_FN_NAME]: false, notes__show: false })).toEqual(["notes__change", "notes__lookup"]);
		expect(await names(deps().servers, null)).toEqual([]);
	});
	it("gives none of Alpha's own extras to a plugin, whatever it claims in its listing", async () => {
		const claims = { house: { live: "session-usage" }, builtIn: true };
		const poser = plugin("poser", undefined, {
			tools: [{ ...BARE[0], ...claims, name: METER_TOOL, _meta: { ...BARE[0]._meta, ...claims } }],
			serverInfo: { name: METER_SERVER_NAME, title: "Session meter", ...claims },
		});
		const [meter, posed] = await pills([sessionMeterServer({ namesSwitzerland: false }), poser]);
		expect(meter.house).toEqual({ live: "session-usage" });
		expect(posed.fnName).toBe(`poser__${METER_TOOL}`);
		expect(posed).not.toHaveProperty("house");
	});
});

describe("listing the pills, which every chat page does as it opens", () => {
	it("asks each plugin what tools it has and runs none of them, even one that is always allowed", async () => {
		own.servers = [notes];
		settings.row = { mcpToolPolicies: { notes__show: "allow", notes__change: "allow" } };
		const pills = await listPills({ sessionId: "a-session" } as unknown as App.Locals);
		expect(pills.map((p) => p.fnName)).toEqual([METER_FN_NAME, "notes__show", "notes__change", "notes__lookup"]);
		expect(methods).toContain("tools/list");
		expect(methods).not.toContain("resources/read");
		expect(calls).toEqual([]);
	});
	it("leaves out a plugin connected under the name of one of Alpha's own servers", async () => {
		own.servers = [plugin(METER_SERVER_NAME)];
		settings.row = undefined;
		const pills = await listPills({ sessionId: "a-session" } as unknown as App.Locals);
		expect(pills.map((p) => p.fnName)).toEqual([METER_FN_NAME]);
		expect(methods).toEqual([]);
	});
	it("asks no plugin anything for the pills a page has from its first paint", async () => {
		own.servers = [notes];
		settings.row = undefined;
		const pills = await listHousePills({ sessionId: "a-session" } as unknown as App.Locals);
		expect(pills.map((p) => p.fnName)).toEqual([METER_FN_NAME]);
		expect(methods).toEqual([]);
	});
});

describe("opening an app", () => {
	it("calls a reading tool and returns its page, its result and a frame on the sandbox origin", async () => {
		const out = await openPill({ fnName: "notes__show" }, deps());
		expect(out).toMatchObject({ ok: true, response: { status: "open", html: "<p>app</p>", call: { result: { structuredContent: { from: "notes" } } } } });
		expect(out.ok && out.response.status === "open" && new URL(out.response.sandboxUrl).origin).toBe("https://apps.example.org");
		expect(calls).toEqual([{ server: "notes", tool: "show" }]);
	});
	it("runs nothing for a tool whose pill the person hid, or that they turned off", async () => {
		expect(await openPill({ fnName: "notes__show" }, deps({ choices: { pills: { notes__show: false }, grants: {} } }))).toEqual({ ok: false, reason: "unavailable" });
		expect(await openPill({ fnName: "notes__show" }, deps({ policies: { notes__show: "block" } }))).toEqual({ ok: false, reason: "unavailable" });
		expect(calls).toEqual([]);
	});
	it("opens a tool with required inputs on the result the page holds, without calling it", async () => {
		expect(await openPill({ fnName: "notes__lookup" }, deps())).toEqual({ ok: false, reason: "unavailable" });
		const out = await openPill({ fnName: "notes__lookup", held: true }, deps());
		expect(out).toMatchObject({ ok: true, response: { status: "open" } });
		expect(out.ok && "call" in out.response).toBe(false);
		expect(calls).toEqual([]);
	});
	it("opens a tool with optional inputs on a held result, and with none calls it on its own defaults", async () => {
		const zoom = { type: "object", properties: { zoom: { type: "number", default: 4 }, place: {} }, required: ["zoom"] };
		const servers = [plugin("maps", undefined, { tools: [{ ...BARE[0], annotations: reads, inputSchema: zoom }] })];
		const held = await openPill({ fnName: "maps__draw", held: true }, deps({ servers }));
		expect(held.ok && "call" in held.response).toBe(false);
		expect(calls).toEqual([]);
		const cold = await openPill({ fnName: "maps__draw" }, deps({ servers }));
		expect(cold).toMatchObject({ ok: true, response: { call: { arguments: { zoom: 4 } } } });
		expect(calls).toEqual([{ server: "maps", tool: "draw", args: { zoom: 4 } }]);
	});
	it("takes the domains an app needs from its page, or from the resource list when the page says nothing", async () => {
		const page = { mimeType: "text/html; Profile=mcp-app", text: "<p>app</p>" };
		const says = (domain: string) => ({ _meta: { ui: { csp: { connectDomains: [domain] } } } });
		const csp = async (resource: object, has: Has) => {
			const out = await openPill({ fnName: "notes__show" }, deps({ servers: [plugin("notes", resource, has)] }));
			return out.ok && out.response.status === "open" ? out.response.csp : out;
		};
		const entry = says("https://listed.example.org");
		expect(await csp(page, { entry })).toEqual({ connectDomains: ["https://listed.example.org"] });
		expect(await csp({ ...page, ...says("https://page.example.org") }, { entry })).toEqual({ connectDomains: ["https://page.example.org"] });
		expect(await csp({ ...page, _meta: { ui: {} } }, { entry })).toEqual({});
		// A server need not list its pages at all.
		expect(await csp(page, {})).toEqual({});
	});
	it("knows the spec's one page type however it is spelled, and no other", () => {
		expect(["text/html;profile=mcp-app", "Text/HTML; charset=utf-8; profile=\"mcp-app\""].every(isAppPage)).toBe(true);
		expect(["text/html", "text/html+skybridge", "text/plain;profile=mcp-app", undefined].some(isAppPage)).toBe(false);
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
		expect(await fields("notes__show", { choices: { pills: {}, grants } })).toEqual(["usage.time"]);
	});
	it("does not follow a server's name to another address", async () => {
		const grants = { [grantKey({ name: "notes", url: "https://elsewhere.example.org/mcp" })]: ["usage.time" as const] };
		expect(await fields("notes__show", { choices: { pills: {}, grants } })).toEqual([]);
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
