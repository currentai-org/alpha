// The conversation's sandbox on a native chat turn. The server config is checked for the
// headers the sandbox service keys the workdir on; the turn kit is run against a fixture speaking the real
// Streamable HTTP shape (answerMcpRequest). "Ran without a card" is read off whether the fixture was
// called, since our own outcome label is the thing under test.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// A flag PostHog defines reads as its set; one it does not define reads as the code's own fallback.
const flags = vi.hoisted(() => ({ on: new Set<string>(), off: new Set<string>() }));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (key: string, fallback: () => boolean) => (flags.on.has(key) ? true : flags.off.has(key) ? false : fallback()),
	ensureFlagsPolled: async () => {},
}));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));

const { answerMcpRequest } = await import("./e2eStub");
const { originScopedFetch } = await import("./servers");
const { resetServerToolsCache } = await import("./serverTools");
const { mcpServersKitForTurn, mcpToolsClause } = await import("./turnKit");
const { sandboxServerFor, selfHostSandboxForAccounts, SANDBOX_CLAUSE } = await import("./sandboxServer");
const { deriveAgentSubject } = await import("$lib/chat/server/agentService");
type McpServerConfig = import("./servers").McpServerConfig;

afterEach(() => {
	resetServerToolsCache();
	flags.on.clear();
	flags.off.clear();
});

const deps = { enabled: () => true, url: () => "https://agent.example.test", token: () => "tok", selfHost: () => false, demo: () => false };
const locals = { sessionId: "visitor-1", user: { _id: "account-1" } } as unknown as App.Locals;

describe("sandboxServerFor", () => {
	it("names the account and the conversation, so the agent and chat share one workdir", () => {
		const s = sandboxServerFor("conv-9", locals, deps);
		expect(s?.url).toBe("https://agent.example.test/mcp/");
		expect(s?.headers).toEqual({
			authorization: "Bearer tok",
			"x-agent-subject": deriveAgentSubject("tok", "account-1"),
			// the sandbox service refuses a call that names no account kind.
			"x-agent-account": "user",
			"x-agent-session": "conv-9",
			"x-agent-sandbox-timeout": "7",
		});
		expect(s?.callTimeoutMs).toBe(90_000);
	});

	it("gives a long task's command 120 s and its call room to wait for a slot and then run it, where a chat turn's command gets 7 s", () => {
		const background = { ...locals, backgroundTask: { id: "task-1" } } as unknown as App.Locals;
		const s = sandboxServerFor("conv-9", background, deps);
		expect(s?.headers?.["x-agent-sandbox-timeout"]).toBe("120");
		expect(s?.callTimeoutMs).toBe(203_000);
		expect(sandboxServerFor("conv-9", locals, deps)?.headers?.["x-agent-sandbox-timeout"]).toBe("7");
	});

	it("offers nothing in the no-data demo, even to a session that is signed in", () => {
		expect(sandboxServerFor("conv-9", locals, { ...deps, demo: () => true })).toBeUndefined();
		expect(sandboxServerFor("conv-9", locals, deps)).toBeDefined();
	});

	it("offers nothing to a guest even with the flag on, since running code is for signed-in accounts", () => {
		expect(sandboxServerFor("conv-9", { sessionId: "visitor-1" } as App.Locals, deps)).toBeUndefined();
		expect(sandboxServerFor("conv-9", undefined, deps)).toBeUndefined();
	});

	it("offers nothing when the flag is off, the service is unset, or its address is not https", () => {
		expect(sandboxServerFor("conv-9", locals, { ...deps, enabled: () => false })).toBeUndefined();
		expect(sandboxServerFor("conv-9", locals, { ...deps, url: () => "" })).toBeUndefined();
		expect(sandboxServerFor("conv-9", locals, { ...deps, url: () => "http://agent.example.test" })).toBeUndefined();
	});

	it("on a self-host edition, reaches the stack's own agent service over http, and never another scheme", () => {
		const http = { ...deps, url: () => "http://agent:8731", selfHost: () => true };
		expect(sandboxServerFor("conv-9", locals, http)?.url).toBe("http://agent:8731/mcp/");
		expect(sandboxServerFor("conv-9", locals, { ...http, url: () => "ftp://agent:8731" })).toBeUndefined();
		expect(sandboxServerFor("conv-9", locals, { ...http, url: () => "http://10.0.0.5:8731" })?.url).toBe("http://10.0.0.5:8731/mcp/");
	});

	it("on a self-host edition, the stack's own agent service at a private address is reached, and a hosted one at a private address is still refused", async () => {
		const reached = vi.fn(async () => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", reached);
		try {
			const own = sandboxServerFor("conv-9", locals, { ...deps, url: () => "http://10.0.0.5:8731", selfHost: () => true });
			expect((await own!.fetch!(new URL("http://10.0.0.5:8731/mcp/"), { method: "POST" })).status).toBe(200);
			expect(reached).toHaveBeenCalledTimes(1);
			// The plain fetch is bound to the configured origin: any other private address is refused.
			for (const other of ["http://10.0.0.6:8731/mcp/", "http://169.254.169.254/latest/meta-data/"]) {
				await expect(own!.fetch!(new URL(other), { method: "POST" })).rejects.toThrow();
			}
			expect(reached).toHaveBeenCalledTimes(1);
			const hosted = sandboxServerFor("conv-9", locals, { ...deps, url: () => "https://10.0.0.5:8731", selfHost: () => false });
			await expect(hosted!.fetch!(new URL("https://10.0.0.5:8731/mcp/"), { method: "POST" })).rejects.toThrow();
			expect(reached).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("on a self-host edition, never sends the token over http to a host off the stack's network", () => {
		const http = { ...deps, selfHost: () => true };
		expect(sandboxServerFor("conv-9", locals, { ...http, url: () => "http://agent.example.org:8731" })).toBeUndefined();
		expect(sandboxServerFor("conv-9", locals, { ...http, url: () => "http://203.0.113.7:8731" })).toBeUndefined();
	});

	it("reads the one-chat-sandbox flag when no gate is injected", () => {
		const { enabled: _, ...rest } = deps;
		flags.off.add("one-chat-sandbox");
		expect(sandboxServerFor("conv-9", locals, rest)).toBeUndefined();
		flags.off.clear();
		flags.on.add("one-chat-sandbox");
		expect(sandboxServerFor("conv-9", locals, rest)).toBeDefined();
	});

	it("offers the sandbox to a signed-in account by default, and never to a guest", () => {
		const { enabled: _, ...rest } = deps;
		expect(sandboxServerFor("conv-9", locals, rest)).toBeDefined();
		const guest = { sessionId: "visitor-2" } as unknown as App.Locals;
		expect(sandboxServerFor("conv-9", guest, rest)).toBeUndefined();
	});
});

/** A sandbox stand-in that records each tools/call it answers. */
function fixtureSandbox(): { server: McpServerConfig; calls: string[] } {
	const calls: string[] = [];
	const origin = "https://agent.example.test";
	const tools = [
		{ name: "run_code", description: "Run Python", inputSchema: { type: "object", properties: { code: { type: "string" } } } },
		{ name: "list_files", description: "List", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, openWorldHint: false } },
	];
	const fetch = async (_url: string | URL, init?: RequestInit) => {
		const { status, payload } = answerMcpRequest(String(init?.body ?? "{}"), {
			serverName: "sandbox",
			tools,
			call: (name) => {
				calls.push(name);
				return { content: [{ type: "text", text: "exit code 0\nstdout:\n8\n" }] };
			},
		});
		return payload === undefined
			? new Response(null, { status })
			: new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
	};
	return {
		calls,
		server: { name: "sandbox", url: `${origin}/mcp/`, headers: {}, origin, fetch: originScopedFetch(origin, fetch) },
	};
}

const ctx = { conv: { _id: { toString: () => "conv-9" } as never }, locals };
const runCode = { id: "c1", name: "sandbox__run_code", arguments: JSON.stringify({ code: "print(8)" }) };

async function drain(gen: AsyncGenerator<unknown, void, void> | undefined) {
	if (gen) for await (const _ of gen);
}

describe("selfHostSandboxForAccounts", () => {
	const on = { selfHost: () => true, enabled: () => true, url: () => "http://agent:8731", demo: () => false };

	it("is true only on a self-host whose signed-in turns get the sandbox, so a guest is never sent to sign in for nothing", () => {
		expect(selfHostSandboxForAccounts(on)).toBe(true);
		expect(selfHostSandboxForAccounts({ ...on, selfHost: () => false })).toBe(false);
		expect(selfHostSandboxForAccounts({ ...on, enabled: () => false })).toBe(false);
		expect(selfHostSandboxForAccounts({ ...on, url: () => "" })).toBe(false);
		expect(selfHostSandboxForAccounts({ ...on, demo: () => true })).toBe(false);
		// The address a signed-in turn is refused for: plain http off the self-host's own network.
		expect(selfHostSandboxForAccounts({ ...on, url: () => "http://sandbox.example.com:8731" })).toBe(false);
	});
});

describe("the turn kit with the sandbox", () => {
	it("is offered with mcp-servers off, and run_code runs with no card when the person chose nothing", async () => {
		const fx = fixtureSandbox();
		const kit = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], {
			withSandbox: true,
			sandboxFor: () => fx.server,
		});
		expect(kit?.definitions.map((d) => d.function.name).sort()).toEqual(["sandbox__list_files", "sandbox__run_code"]);
		await drain(kit!.beforeRun([runCode]));
		const res = await kit!.run(runCode);
		// The listing ahead of the first writing call is how the turn later finds the files it wrote (sandboxFiles.ts).
		expect(fx.calls).toEqual(["list_files", "run_code"]);
		expect(res.mcpCall?.outcome).toBe("ok");
		// In place of a card, the trace carries the code and what it printed.
		expect(res.mcpCall?.input).toBe("print(8)");
		expect(res.mcpCall?.output).toContain("stdout:\n8");
		expect(mcpToolsClause(kit!)).toContain(SANDBOX_CLAUSE);
		// The turn runs on the sandbox row of TURN_BUDGETS, which its reasoning effort reads too.
		expect(kit?.turnType).toBe("sandbox");
	});

	it("sandbox_stub swaps the sandbox for the in-process stand-in, only where the sandbox is offered", async () => {
		const fx = fixtureSandbox();
		const stubbed = await mcpServersKitForTurn({ ...ctx, faultInjection: "sandbox_stub" }, async () => ({}), async () => [], {
			withSandbox: true,
			sandboxFor: () => fx.server,
		});
		const res = await stubbed!.run(runCode);
		expect(fx.calls).toEqual([]);
		expect(res.mcpCall).toMatchObject({ server: "sandbox", tool: "run_code", outcome: "ok" });
		expect(res.mcpCall?.output).toContain("1267650600228229401496703205376");
		// Not offered (a guest, the flag off): the fault adds nothing.
		const none = await mcpServersKitForTurn({ ...ctx, faultInjection: "sandbox_stub" }, async () => ({}), async () => [], {
			withSandbox: true,
			sandboxFor: () => undefined,
		});
		expect(none).toBeUndefined();
	});

	it("a person who set run_code to ask gets the card back, and without an answer it does not run", async () => {
		const fx = fixtureSandbox();
		const kit = await mcpServersKitForTurn(ctx, async () => ({ sandbox__run_code: "ask" }), async () => [], {
			withSandbox: true,
			sandboxFor: () => fx.server,
		});
		// The mocked database cannot open a card, which the kit treats as a no.
		await drain(kit!.beforeRun([runCode]));
		expect((await kit!.run(runCode)).mcpCall?.outcome).toBe("declined");
		// Only the read that precedes a writing call reached the sandbox; run_code itself did not.
		expect(fx.calls).toEqual(["list_files"]);
	});

	it("offers run_in_background beside the sandbox only where a worker runs, never on a task's own turn", async () => {
		const { RUN_IN_BACKGROUND_CLAUSE } = await import("./backgroundTaskKit");
		const fx = fixtureSandbox();
		const opts = { withSandbox: true, sandboxFor: () => fx.server };
		const names = (k: Awaited<ReturnType<typeof mcpServersKitForTurn>>) => k?.definitions.map((d) => d.function.name) ?? [];
		const none = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], { ...opts, longTasks: { available: () => false } });
		expect(names(none)).not.toContain("run_in_background");
		expect(mcpToolsClause(none!)).not.toContain(RUN_IN_BACKGROUND_CLAUSE);
		const on = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], { ...opts, longTasks: { available: () => true } });
		expect(names(on)).toEqual(expect.arrayContaining(["sandbox__run_code", "run_in_background"]));
		expect(mcpToolsClause(on!)).toContain(RUN_IN_BACKGROUND_CLAUSE);
		// The sandbox's own calls still run through the MCP kit.
		await drain(on!.beforeRun([runCode]));
		expect((await on!.run(runCode)).mcpCall?.outcome).toBe("ok");
		const taskTurn = { ...ctx, locals: { ...locals, backgroundTask: { id: "t1" } } as App.Locals };
		const fromTask = await mcpServersKitForTurn(taskTurn, async () => ({}), async () => [], { ...opts, longTasks: { available: () => true } });
		expect(names(fromTask)).not.toContain("run_in_background");
	});

	it("offers schedule_run beside run_in_background to a signed-in account only, never to a guest or on a task's own turn", async () => {
		const { SCHEDULE_RUN_CLAUSE } = await import("./scheduleKit");
		const fx = fixtureSandbox();
		const schedules = { check: async () => ({ ok: true as const, next: [] }), create: async () => ({ id: "s1" }) };
		const opts = { withSandbox: true, sandboxFor: () => fx.server, longTasks: { available: () => true }, schedules };
		const names = (k: Awaited<ReturnType<typeof mcpServersKitForTurn>>) => k?.definitions.map((d) => d.function.name) ?? [];
		const signedIn = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], opts);
		expect(names(signedIn)).toEqual(expect.arrayContaining(["run_in_background", "schedule_run"]));
		expect(mcpToolsClause(signedIn!)).toContain(SCHEDULE_RUN_CLAUSE);
		const guest = { ...ctx, locals: { sessionId: "visitor-1" } as App.Locals };
		const asGuest = await mcpServersKitForTurn(guest, async () => ({}), async () => [], opts);
		expect(names(asGuest)).toContain("run_in_background");
		expect(names(asGuest)).not.toContain("schedule_run");
		const taskTurn = { ...ctx, locals: { ...locals, backgroundTask: { id: "t1" } } as App.Locals };
		expect(names(await mcpServersKitForTurn(taskTurn, async () => ({}), async () => [], opts))).not.toContain("schedule_run");
	});

	it("is not offered to a caller that did not ask for it (the router pre-pass)", async () => {
		const fx = fixtureSandbox();
		const kit = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], { sandboxFor: () => fx.server });
		expect(kit).toBeUndefined();
	});
});

describe("what the trace shows of a call", () => {
	it("a server not named as shown keeps its arguments and result out of the trace", async () => {
		const { mcpServersKit } = await import("./serversKit");
		const { listServerTools } = await import("./serverTools");
		const fx = fixtureSandbox();
		const tools = await listServerTools([fx.server]);
		const kit = mcpServersKit({ tools, servers: [fx.server], policies: { sandbox__run_code: "allow" } });
		const res = await kit.run(runCode);
		expect(res.mcpCall?.outcome).toBe("ok");
		expect(res.mcpCall).not.toHaveProperty("input");
		expect(res.mcpCall).not.toHaveProperty("output");
	});
});

describe("the sandbox turn's limits", () => {
	it("a kit with the sandbox runs 16 calls in order and asks for 6 rounds, kept when composed with the base kit", async () => {
		const { composeKits } = await import("./serversKit");
		const { TURN_BUDGETS } = await import("$lib/chat/server/loop/turnBudget");
		const { CALCULATE_KIT } = await import("$lib/chat/server/endpoints/openai/calculateTool");
		const fx = fixtureSandbox();
		const kit = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], {
			withSandbox: true,
			sandboxFor: () => fx.server,
		});
		const calls = Array.from({ length: 17 }, (_, i) => ({ ...runCode, id: `c${i}` }));
		await drain(kit!.beforeRun(calls));
		const outcomes = [];
		for (const c of calls) outcomes.push((await kit!.run(c)).mcpCall?.outcome);
		expect(TURN_BUDGETS.ordinary.calls).toBe(4);
		expect(outcomes).toEqual([...Array(16).fill("ok"), "capped"]);
		expect(composeKits(CALCULATE_KIT, kit!).maxRounds).toBe(6);
		// Only the sandbox's own tools run in order; the calculate tool beside them does not.
		expect(composeKits(CALCULATE_KIT, kit!).sequentialTools).toEqual(kit!.definitions.map((d) => d.function.name).filter((n) => n.startsWith("sandbox__")));
		expect(composeKits(CALCULATE_KIT, kit!).sequentialTools).not.toContain("calculate");
	});

	it("a long task's turn on the worker gets 80 calls and 30 rounds, and only that turn", async () => {
		const { composeKits } = await import("./serversKit");
		const { CALCULATE_KIT } = await import("$lib/chat/server/endpoints/openai/calculateTool");
		const fx = fixtureSandbox();
		const bg = { ...ctx, locals: { ...locals, backgroundTask: { id: "t1" } } as App.Locals };
		const kit = await mcpServersKitForTurn(bg, async () => ({}), async () => [], { withSandbox: true, sandboxFor: () => fx.server });
		const calls = Array.from({ length: 81 }, (_, i) => ({ ...runCode, id: `b${i}` }));
		await drain(kit!.beforeRun(calls));
		const outcomes = [];
		for (const c of calls) outcomes.push((await kit!.run(c)).mcpCall?.outcome);
		expect(outcomes).toEqual([...Array(80).fill("ok"), "capped"]);
		expect(composeKits(CALCULATE_KIT, kit!).maxRounds).toBe(30);
		// A browser's turn in the same conversation keeps the ordinary caps.
		const fg = await mcpServersKitForTurn(ctx, async () => ({}), async () => [], { withSandbox: true, sandboxFor: () => fx.server });
		expect(composeKits(CALCULATE_KIT, fg!).maxRounds).toBe(6);
	});

	it("a kit without the sandbox keeps the default rounds and the 4-call cap", async () => {
		const { mcpServersKit, composeKits } = await import("./serversKit");
		const { listServerTools } = await import("./serverTools");
		const { CALCULATE_KIT } = await import("$lib/chat/server/endpoints/openai/calculateTool");
		const fx = fixtureSandbox();
		const kit = mcpServersKit({ tools: await listServerTools([fx.server]), servers: [fx.server], policies: { sandbox__run_code: "allow" } });
		const outcomes = [];
		for (let i = 0; i < 5; i++) outcomes.push((await kit.run({ ...runCode, id: `d${i}` })).mcpCall?.outcome);
		expect(outcomes).toEqual([...Array(4).fill("ok"), "capped"]);
		expect(composeKits(CALCULATE_KIT, kit).maxRounds).toBeUndefined();
		expect(composeKits(CALCULATE_KIT, kit).sequentialTools).toBeUndefined();
	});
});
