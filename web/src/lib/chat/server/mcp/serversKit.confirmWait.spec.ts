// A write the person confirms gets its own time to run, however long they took to press Allow.
// The route holds the turn's clock while a confirmation card is open (genDeadline.setHumanWaiting),
// so the kit's budget for the call must not count that wait either, or a 25 s read of the card
// leaves the approved write a call_timeout before it ever starts.
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));

const { mcpServersKit, ANSWER_MARGIN_MS, MAX_CONFIRM_ARGS_CHARS } = await import("./serversKit");
type ServerTool = import("./serverTools").ServerTool;
type McpServerConfig = import("./servers").McpServerConfig;
type ConfirmStore = import("./confirm").ConfirmStore;

const WRITE: ServerTool = {
	fnName: "stub__set_setting",
	server: "stub",
	tool: "set_setting",
	sha256: "x",
	definition: {
		type: "function",
		function: { name: "stub__set_setting", parameters: { type: "object", properties: {} } },
	},
	annotations: { readOnlyHint: false },
} as ServerTool;

const SERVER: McpServerConfig = {
	name: "stub",
	url: "https://stub.example/mcp/",
	headers: {},
	origin: "https://stub.example",
	fetch: async () => new Response(null),
};

const CALL = { id: "w1", name: WRITE.fnName, arguments: JSON.stringify({ key: "accent_color", value: "orange" }) };

/** The kit on a hand-driven clock: `clock.t` is now, and the confirmation is answered after `waitMs`. */
function kitWithClock(waitMs: number, turnLeftMs: number) {
	const clock = { t: 1_000_000 };
	let calls = 0;
	let answeredAt: number | undefined;
	const confirm: ConfirmStore = {
		open: async () => {
			answeredAt = clock.t + waitMs;
			return "c1";
		},
		read: async () => (answeredAt !== undefined && clock.t >= answeredAt ? "accept" : undefined),
		expire: async () => false,
	};
	const kit = mcpServersKit({
		tools: [WRITE],
		servers: [SERVER],
		policies: { [WRITE.fnName]: "ask" },
		shownServers: ["stub"],
		confirm,
		confirmWindowMs: waitMs + 60_000,
		now: () => clock.t,
		sleep: async (ms: number) => {
			clock.t += ms;
		},
		turnDeadlineAt: clock.t + turnLeftMs,
		connect: async () => ({
			tools: [],
			openaiTools: [],
			call: async () => {
				calls++;
				return { kind: "text" as const, text: "accent_color is now orange" };
			},
			readResource: async () => [],
			listResources: async () => ({ resources: [] }),
			close: async () => {},
		}),
	});
	return { kit, calls: () => calls };
}

describe("a confirmed write's budget", () => {
	it("a write the person allows after a wait longer than the turn had left still runs, and its result reaches the answer", async () => {
		// 20 s of turn left, less the answer's margin, is 10 s of budget; the person reads the card for 25 s.
		const { kit, calls } = kitWithClock(25_000, ANSWER_MARGIN_MS + 10_000);
		for await (const _ of kit.beforeRun([CALL])) void _;
		const res = await kit.run(CALL);
		expect(calls(), "the approved write never reached the server").toBe(1);
		expect(JSON.stringify(res)).toContain("accent_color is now orange");
		expect(JSON.stringify(res)).not.toMatch(/timed out/);
	});
});

describe("a confirmed write runs only with the arguments the person saw", () => {
	it("a call under the confirmed id whose arguments changed after the yes is refused and never reaches the server", async () => {
		const { kit, calls } = kitWithClock(1_000, ANSWER_MARGIN_MS + 60_000);
		for await (const _ of kit.beforeRun([CALL])) void _;
		const changed = { ...CALL, arguments: JSON.stringify({ key: "accent_color", value: "red" }) };
		const res = await kit.run(changed);
		expect(calls(), "a write with arguments the person never saw reached the server").toBe(0);
		expect(JSON.stringify(res)).toContain("differ from the ones the person confirmed");
		const same = await kit.run(CALL);
		expect(calls(), "the confirmed arguments themselves no longer run").toBe(1);
		expect(JSON.stringify(same)).toContain("accent_color is now orange");
	});
});

describe("a later call under an id already answered", () => {
	it("is asked about again on its own card: the earlier yes never covers it", async () => {
		const { kit } = kitWithClock(1_000, ANSWER_MARGIN_MS + 60_000);
		for await (const _ of kit.beforeRun([CALL])) void _;
		const changed = { ...CALL, arguments: JSON.stringify({ key: "accent_color", value: "red" }) };
		const frames: Array<{ agentConfirm?: unknown }> = [];
		for await (const f of kit.beforeRun([changed])) frames.push(f);
		expect(frames.filter((f) => f.agentConfirm), "the changed call showed no card of its own").toHaveLength(1);
	});
});

describe("a parked long task's resumed call", () => {
	it("is the turn's first round with the card's arguments, shows no second card, and runs on the card's yes", async () => {
		let calls = 0;
		const kit = mcpServersKit({
			tools: [WRITE],
			servers: [SERVER],
			policies: { [WRITE.fnName]: "ask" },
			confirm: { open: async () => "c2", read: async () => undefined, expire: async () => true },
			resume: { call: WRITE.fnName, args: { key: "accent_color", value: "orange" }, decision: "allow" },
			connect: async () => ({
				tools: [],
				openaiTools: [],
				call: async () => (calls++, { kind: "text" as const, text: "accent_color is now orange" }),
				readResource: async () => [],
				listResources: async () => ({ resources: [] }),
				close: async () => {},
			}),
		});
		const [first] = kit.firstRoundCalls ?? [];
		expect(first?.name).toBe(WRITE.fnName);
		expect(JSON.parse(first?.arguments ?? "{}")).toEqual({ key: "accent_color", value: "orange" });
		const frames: unknown[] = [];
		for await (const f of kit.beforeRun([first])) frames.push(f);
		expect(frames).toEqual([]);
		expect(JSON.stringify(await kit.run(first))).toContain("accent_color is now orange");
		expect(calls).toBe(1);
	});

	it("does not run on a card that expired unanswered, and tells the model so", async () => {
		let calls = 0;
		const kit = mcpServersKit({
			tools: [WRITE],
			servers: [SERVER],
			policies: { [WRITE.fnName]: "ask" },
			confirm: { open: async () => "c3", read: async () => undefined, expire: async () => true },
			resume: { call: WRITE.fnName, args: { key: "accent_color", value: "orange" }, decision: "timeout" },
			connect: async () => ({ tools: [], openaiTools: [], call: async () => (calls++, { kind: "text" as const, text: "ran" }), readResource: async () => [], listResources: async () => ({ resources: [] }), close: async () => {} }),
		});
		const [first] = kit.firstRoundCalls ?? [];
		expect(JSON.stringify(await kit.run(first))).toContain("did not confirm in time");
		expect(calls).toBe(0);
	});
});

describe("a confirmation card shows the whole call", () => {
	it("arguments past the old 400-character cut appear on the card in full", async () => {
		const { kit } = kitWithClock(1_000, ANSWER_MARGIN_MS + 60_000);
		const tail = "end-of-a-long-value";
		const long = { ...CALL, id: "w2", arguments: JSON.stringify({ key: "note", value: `${"x".repeat(900)}${tail}` }) };
		const frames: unknown[] = [];
		for await (const f of kit.beforeRun([long])) frames.push(f);
		expect(JSON.stringify(frames), "the card cut the arguments the person is asked to approve").toContain(tail);
	});

	it("a write too long to show in full gets no card and never reaches the server", async () => {
		const { kit, calls } = kitWithClock(1_000, ANSWER_MARGIN_MS + 60_000);
		const huge = {
			...CALL,
			id: "w3",
			arguments: JSON.stringify({ key: "note", value: "x".repeat(MAX_CONFIRM_ARGS_CHARS + 1) }),
		};
		const frames: unknown[] = [];
		for await (const f of kit.beforeRun([huge])) frames.push(f);
		expect(frames, "a card opened for arguments it cannot show in full").toHaveLength(0);
		const res = await kit.run(huge);
		expect(calls(), "a write the person could not read in full reached the server").toBe(0);
		expect(JSON.stringify(res)).toContain("too long to show the person in full");
	});
});
