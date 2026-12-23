// What an open app may do with its own server, against plugins answering in-process through the real MCP client.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpAppServerRequest } from "$lib/chat/mcpApps/payload";

vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));
vi.mock("../operatorServerList", () => ({ readOperatorServerList: async () => ({ servers: [] }) }));
vi.mock("../userServers", () => ({ userMcpServersFor: async () => [] }));
vi.mock("$lib/chat/server/models", () => ({ defaultModel: undefined, models: [] }));
vi.mock("./config", () => ({ mcpAppsFor: () => ({ sandboxOrigin: "https://apps.example.org" }), SANDBOX_PATH: "/chat/api/mcp-apps/sandbox" }));

const { resetServerToolsCache } = await import("../serverTools");
const { canonicalJson } = await import("../canonicalJson");
const { MAX_ANSWER_CHARS, appRequest, shownArguments } = await import("./appRequests");
const { METER_SERVER_NAME, METER_TOOL, sessionMeterServer } = await import("./meterServer");
const { BARE, calls, methods, plugin, reads } = await import("./testPlugin");
type AppRequestDeps = import("./appRequests").AppRequestDeps;

const any = { type: "object", properties: {} };
const only = (...visibility: string[]) => ({ _meta: { ui: { visibility } } });
const TOOLS = [
	{ ...BARE[0], name: "show", annotations: reads },
	{ name: "poll", inputSchema: any, annotations: reads, ...only("app") },
	{ name: "ask_model", inputSchema: any, annotations: reads, ...only("model") },
	{ name: "write", inputSchema: any, annotations: { readOnlyHint: false } },
];
const notes = plugin("notes", undefined, { tools: TOOLS, entry: {} });
const mail = plugin("mail", undefined, { tools: [...TOOLS, { name: "send", inputSchema: any, annotations: reads }] });

/** A person's own answers: yes to a card covers the one call it showed, once, as the stored row does. */
function person() {
	const cards = new Map<string, string>();
	return {
		open: vi.fn(async ({ message: _message, ...call }: object & { message: string }) => {
			cards.set("card-1", canonicalJson(call));
			return "card-1" as string | null;
		}),
		take: vi.fn(async (id: string, call: object) => cards.get(id) === canonicalJson(call) && cards.delete(id)),
	};
}
const deps = (over: Partial<AppRequestDeps> = {}): AppRequestDeps => ({
	servers: [sessionMeterServer({ namesSwitzerland: false }), notes, mail],
	choices: { pills: {}, grants: {} },
	policies: {},
	...over,
});
const call = (name: string, over: object = {}): McpAppServerRequest => ({ method: "tools/call", name, arguments: {}, ...over });
const ask = (req: McpAppServerRequest, over: Partial<AppRequestDeps> = {}) => appRequest("notes__show", req, deps(over));
const refusal = (reason: string) => ({ ok: false, reason });

beforeEach(() => {
	calls.length = 0;
	methods.length = 0;
	resetServerToolsCache();
});

describe("an open app calling a tool", () => {
	it("runs a reading tool of its own server, one kept for apps among them, and gets the whole result", async () => {
		const out = await ask(call("poll", { arguments: { since: 3 } }));
		expect(out).toMatchObject({ ok: true, response: { status: "done", result: { structuredContent: { from: "notes" }, content: [{ text: "ran" }] } } });
		expect(calls).toEqual([{ server: "notes", tool: "poll", args: { since: 3 } }]);
	});
	it("cannot reach another plugin's tool or Alpha's own, whatever name it gives", async () => {
		for (const name of ["send", "mail__send", "mail/send", METER_TOOL, `${METER_SERVER_NAME}__${METER_TOOL}`]) {
			expect(await ask(call(name))).toEqual(refusal("not_offered"));
		}
		expect(calls).toEqual([]);
	});
	it("is refused a tool its server keeps from apps", async () => {
		expect(await ask(call("ask_model"))).toEqual(refusal("not_offered"));
		expect(calls).toEqual([]);
	});
	it("is refused a tool the person turned off, even with a yes in hand", async () => {
		const policies = { notes__write: "block" as const, notes__poll: "block" as const };
		expect(await ask(call("poll"), { policies })).toEqual(refusal("blocked"));
		expect(await ask(call("write", { confirmId: "card-1" }), { policies, confirm: person() })).toEqual(refusal("blocked"));
		expect(calls).toEqual([]);
	});
	it("gets nothing once its app is turned off, or for an app the person does not have", async () => {
		expect(await ask(call("poll"), { choices: { pills: { notes__show: false }, grants: {} } })).toEqual(refusal("unavailable"));
		expect(await appRequest("ghost__show", call("poll"), deps())).toEqual(refusal("unavailable"));
		// A tool with no app of its own opens nothing, so nothing can ask in its name.
		expect(await appRequest("mail__send", call("poll"), deps())).toEqual(refusal("unavailable"));
		expect(calls).toEqual([]);
	});
});

describe("a call that may change something", () => {
	const write = (args: object, over: object = {}) => call("write", { arguments: args, ...over });

	it("asks first, showing the exact arguments, and runs once on the yes", async () => {
		const confirm = person();
		const out = await ask(write({ path: "a.txt" }), { confirm });
		expect(out).toMatchObject({ ok: true, response: { status: "confirm", confirmId: "card-1", title: "run write on notes" } });
		expect(out.ok && out.response.status === "confirm" && out.response.summary).toContain('"path": "a.txt"');
		expect(calls).toEqual([]);
		const yes = write({ path: "a.txt" }, { confirmId: "card-1" });
		expect(await ask(yes, { confirm })).toMatchObject({ ok: true, response: { status: "done" } });
		expect(await ask(yes, { confirm })).toEqual(refusal("not_allowed"));
		expect(calls).toEqual([{ server: "notes", tool: "write", args: { path: "a.txt" } }]);
	});
	it("does not run on a yes given to different arguments", async () => {
		const confirm = person();
		await ask(write({ path: "a.txt" }), { confirm });
		expect(await ask(write({ path: "b.txt" }, { confirmId: "card-1" }), { confirm })).toEqual(refusal("not_allowed"));
		expect(calls).toEqual([]);
	});
	it("runs without asking when the person always allows the tool", async () => {
		const confirm = person();
		expect(await ask(write({}), { confirm, policies: { notes__write: "allow" } })).toMatchObject({ ok: true, response: { status: "done" } });
		expect(confirm.open).not.toHaveBeenCalled();
	});
	it("is refused with no chat to ask in, while another question is open, or when the page says not to ask", async () => {
		expect(await ask(write({}))).toEqual(refusal("needs_conversation"));
		const busy = person();
		busy.open.mockResolvedValue(null);
		expect(await ask(write({}), { confirm: busy })).toEqual(refusal("busy"));
		const quiet = person();
		expect(await ask(write({}, { quiet: true }), { confirm: quiet })).toEqual(refusal("busy"));
		expect(quiet.open).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});
	it("is refused when its arguments are too long for a person to read", async () => {
		const confirm = person();
		expect(await ask(write({ text: "x".repeat(20_000) }), { confirm })).toEqual(refusal("too_long"));
		expect(confirm.open).not.toHaveBeenCalled();
	});
	it("spells out what would not be seen on the card, and leaves ordinary writing alone", () => {
		expect(shownArguments({ to: "a\u202Eb\u200B" })).toContain("a\\u{202e}b\\u{200b}");
		expect(shownArguments({ to: "می‌خواهم 👩‍🔬 naïve" })).toContain("می‌خواهم 👩‍🔬 naïve");
	});
});

describe("an open app reading resources", () => {
	it("reads and lists those of its own server", async () => {
		expect(await ask({ method: "resources/read", uri: "notes://today" })).toMatchObject({ ok: true, response: { result: { contents: [{ uri: "notes://today" }] } } });
		expect(await ask({ method: "resources/list" })).toMatchObject({ ok: true, response: { result: { resources: [{ uri: "ui://plugin/app.html" }] } } });
		expect(calls).toEqual([]);
	});
	it("gets a refusal, not a part, for an answer too large to pass on", async () => {
		const servers = [plugin("notes", { text: "x".repeat(MAX_ANSWER_CHARS + 1) }, { tools: TOOLS })];
		expect(await ask({ method: "resources/read", uri: "notes://big" }, { servers })).toEqual(refusal("too_large"));
	});
	it("gets a refusal when its server has none, or the app was closed meanwhile", async () => {
		expect(await appRequest("mail__show", { method: "resources/list" }, deps())).toEqual(refusal("failed"));
		methods.length = 0;
		expect(await ask(call("poll"), { signal: AbortSignal.abort() })).toEqual(refusal("failed"));
		expect(calls).toEqual([]);
	});
});
