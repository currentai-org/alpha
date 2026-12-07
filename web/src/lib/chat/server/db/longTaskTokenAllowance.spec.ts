import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NativeToolKit, StreamedToolCall, TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";
import type { ModelPrice } from "$lib/chat/server/modelPrice";

const { insertOne, find } = vi.hoisted(() => ({ insertOne: vi.fn(), find: vi.fn() }));
vi.mock("$lib/chat/server/database", () => ({ collections: { messageEvents: { insertOne, find } } }));
vi.mock("$lib/chat/server/logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/logger", () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
	ensureFlagsPolled: async () => {},
	flagsDebugState: () => ({ polledOk: true, lastRefreshAt: 0, size: 1 }),
}));

const {
	budgetedRetry,
	longTaskBudgetRoom,
	longTaskTokensPerDay,
	longTaskTokensSpent,
	longTaskTurnBudget,
	meterRoundTokens,
	recordLongTaskTokens,
} = await import("./longTaskTokenAllowance");
const { runTurnLoop } = await import("$lib/chat/server/loop/runTurnLoop");
const { LONG_TASK_TOKENS_PER_DAY, LONG_TASKS_UNFINISHED_PER_ACCOUNT } = await import("../../../../../config/usageLimits");
const { STAFF_TIER } = await import("$lib/chat/server/teamAccount");

const visitor = { _id: "u1", email: "someone@example.com", emailVerified: true } as unknown as App.Locals["user"];
const team = { _id: "u2", email: "someone@currentai.org", emailVerified: true } as unknown as App.Locals["user"];
const task = { backgroundTask: { id: "t1" } };
const NOW = 1_800_000_000_000;

beforeEach(() => {
	insertOne.mockReset().mockResolvedValue(undefined);
	find.mockReset();
});

describe("the daily long-task token budget's size", () => {
	it("gives a visitor the committed number and a verified team account the staff tier's", () => {
		expect(longTaskTokensPerDay(visitor)).toBe(LONG_TASK_TOKENS_PER_DAY);
		expect(longTaskTokensPerDay(team)).toBe(STAFF_TIER.longTaskTokensPerDay);
		expect(STAFF_TIER.longTaskTokensPerDay).toBeGreaterThan(LONG_TASK_TOKENS_PER_DAY);
	});
});

describe("what the account has spent is the sum of its unexpired rounds", () => {
	it("sums tokens and finds when the oldest stops counting", async () => {
		const early = new Date(NOW + 3_600_000);
		find.mockReturnValue({ toArray: async () => [{ tokens: 1000, expiresAt: new Date(NOW + 7_200_000) }, { tokens: 500, expiresAt: early }] });
		expect(await longTaskTokensSpent("u1", NOW)).toEqual({ used: 1500, oldestExpiresAt: early });
		expect(find.mock.calls[0][0]).toMatchObject({ type: "longTaskTokens", userId: "u1" });
	});

	it("reads as unknown, not as zero, when the read fails", async () => {
		find.mockImplementation(() => {
			throw new Error("db down");
		});
		expect(await longTaskTokensSpent("u1", NOW)).toBeNull();
	});

	it("records a round's tokens for 24 hours, and nothing for a round that spent none", async () => {
		await recordLongTaskTokens("u1", 1234.4, NOW);
		await recordLongTaskTokens("u1", 0, NOW);
		expect(insertOne).toHaveBeenCalledTimes(1);
		expect(insertOne.mock.calls[0][0]).toMatchObject({ type: "longTaskTokens", userId: "u1", tokens: 1234, expiresAt: new Date(NOW + 86_400_000) });
	});
});

describe("a task is not queued once the day's budget is spent", () => {
	it("refuses at the limit, saying when budget comes back", async () => {
		const spent = async () => ({ used: LONG_TASK_TOKENS_PER_DAY, oldestExpiresAt: new Date(NOW + 3 * 3_600_000) });
		const room = await longTaskBudgetRoom(visitor, { now: () => NOW, spent, unfinished: async () => 0 });
		expect(room).toEqual({ ok: false, text: expect.stringContaining("used up") });
		expect(room.ok === false && room.text).toContain("in about 3 hours");
	});

	it("allows under the limit, a team account past a visitor's limit, and a failed read", async () => {
		const at = (used: number) => async () => ({ used });
		expect(await longTaskBudgetRoom(visitor, { now: () => NOW, spent: at(LONG_TASK_TOKENS_PER_DAY - 1), unfinished: async () => 0 })).toEqual({ ok: true });
		expect(await longTaskBudgetRoom(team, { now: () => NOW, spent: at(LONG_TASK_TOKENS_PER_DAY), unfinished: async () => 0 })).toEqual({ ok: true });
		expect(await longTaskBudgetRoom(visitor, { now: () => NOW, spent: async () => null, unfinished: async () => 0 })).toEqual({ ok: true });
	});
});

describe("an account's unfinished long tasks", () => {
	const spent = async () => ({ used: 0 });
	it("refuses a task once the account has as many unfinished as the setting allows, saying to ask again later", async () => {
		const room = await longTaskBudgetRoom(visitor, { now: () => NOW, spent, unfinished: async () => LONG_TASKS_UNFINISHED_PER_ACCOUNT });
		expect(room).toEqual({ ok: false, text: expect.stringContaining("waiting or running") });
		expect(room.ok === false && room.text).toContain("once one of them finishes");
	});

	it("allows one under the setting, the same for a team account, and allows when the count fails", async () => {
		const under = async () => LONG_TASKS_UNFINISHED_PER_ACCOUNT - 1;
		expect(await longTaskBudgetRoom(visitor, { now: () => NOW, spent, unfinished: under })).toEqual({ ok: true });
		expect(await longTaskBudgetRoom(team, { now: () => NOW, spent, unfinished: async () => LONG_TASKS_UNFINISHED_PER_ACCOUNT })).toEqual({
			ok: false,
			text: expect.stringContaining("waiting or running"),
		});
		expect(await longTaskBudgetRoom(visitor, { now: () => NOW, spent, unfinished: async () => null })).toEqual({ ok: true });
	});
});

describe("a long task's turn meters its rounds", () => {
	it("only a long task's turn, for a signed-in account, gets a meter", async () => {
		const spent = async () => ({ used: 0 });
		expect(await longTaskTurnBudget({ user: visitor }, { spent })).toBeUndefined();
		expect(await longTaskTurnBudget({ user: undefined, ...task } as never, { spent })).toBeUndefined();
		expect(await longTaskTurnBudget({ user: visitor, ...task }, { spent })).toBeDefined();
	});

	it("starts from what the account already spent today and is exhausted at the limit", async () => {
		const recorded: number[] = [];
		const budget = await longTaskTurnBudget(
			{ user: visitor, ...task },
			{ now: () => NOW, spent: async () => ({ used: LONG_TASK_TOKENS_PER_DAY - 100 }), record: async (_u, n) => void recorded.push(n) }
		);
		expect(budget!.exhausted()).toBe(false);
		budget!.spend(60);
		expect(budget!.exhausted()).toBe(false);
		budget!.spend(40);
		expect(budget!.exhausted()).toBe(true);
		expect(recorded).toEqual([60, 40]);
		expect(budget!.closingNote()).toContain("used up");
	});

	it("counts the usage a round's stream carries, passing every chunk on", async () => {
		const seen: number[] = [];
		const budget = { spend: (n: number) => void seen.push(n), exhausted: () => false, closingNote: () => "", roundEnded: () => {}, totals: () => ({ rounds: 0, tokens: 0 }), meter: () => "" };
		const chunks = [{ token: { text: "a" } }, { usage: { totalTokens: 900 } }, { usage: { promptTokens: 70, completionTokens: 30 } }];
		const out: unknown[] = [];
		for await (const c of meterRoundTokens((async function* () { yield* chunks; })(), budget)) out.push(c);
		expect(out).toEqual(chunks);
		expect(seen).toEqual([900, 100]);
	});

	it("totals the turn's own rounds and tokens, counting a round only when its stream ran to its end", async () => {
		const budget = (await longTaskTurnBudget({ user: visitor, ...task }, { now: () => NOW, spent: async () => ({ used: 5_000 }), record: async () => {} }))!;
		const round = (usage: number, fail = false) =>
			meterRoundTokens(
				(async function* () {
					yield { usage: { totalTokens: usage } };
					if (fail) throw new Error("429");
				})(),
				budget
			);
		for await (const _ of round(300)) void _;
		await expect(async () => {
			for await (const _ of round(0, true)) void _;
		}).rejects.toThrow("429");
		for await (const _ of round(200)) void _;
		// The 5,000 spent before the turn are the account's, not this turn's.
		expect(budget.totals()).toEqual({ rounds: 2, tokens: 500 });
	});
});

// The check this file exists for: once a running task's rounds spend the account's budget, its next round
// is the closing one, which carries the note telling the person, and no more tools run.
describe("a running task stops calling tools at the next round once its account's budget is spent", () => {
	type Chunk = TextGenerationStreamOutputSimplified;
	const toolCall = (id: string): Chunk => ({
		token: { id: 1, text: "", logprob: 0, special: true },
		generated_text: null,
		details: null,
		toolCalls: [{ id, name: "run_code", arguments: "{}" }],
	});
	const usage = (totalTokens: number) => ({ token: { id: 0, text: "", logprob: 0, special: true }, generated_text: null, details: null, usage: { totalTokens } }) as unknown as Chunk;
	const answer: Chunk = { token: { id: 0, text: "Done.", logprob: 0, special: false }, generated_text: null, details: null };

	function kit(ran: string[]): NativeToolKit {
		return {
			label: "test",
			definitions: [{ type: "function", function: { name: "run_code", description: "Runs code.", parameters: { type: "object", properties: {} } } }],
			async run(c: StreamedToolCall) {
				ran.push(c.id);
				return { content: "ran", mcpCall: { server: "sandbox", tool: "run_code", outcome: "ok", ms: 1 } };
			},
			sequentialTools: ["run_code"],
		};
	}

	// Each tool round spends 1,000 tokens: 800 prompt, 200 completion.
	const roundUsage = { token: { id: 0, text: "", logprob: 0, special: true }, generated_text: null, details: null, usage: { promptTokens: 800, completionTokens: 200 } } as unknown as Chunk;

	async function runTask(budgetLeft: number, opts: { price?: ModelPrice; usdCeiling?: number } = {}) {
		const budget = await longTaskTurnBudget(
			{ user: visitor, ...task },
			{ now: () => NOW, spent: async () => ({ used: LONG_TASK_TOKENS_PER_DAY - budgetLeft }), record: async () => {}, usdCeiling: opts.usdCeiling }
		);
		const sent: { choice: unknown; last: unknown; lastUser: unknown }[] = [];
		const ran: string[] = [];
		let n = 0;
		const attempt = async (messages: { role?: string; content?: unknown }[], choice: unknown) => {
			sent.push({ choice, last: messages[messages.length - 1]?.content, lastUser: messages.filter((m) => m.role === "user").pop()?.content });
			const round = n++;
			const stream =
				choice === "none"
					? (async function* () { yield answer; })()
					: opts.price
						? (async function* () { yield roundUsage; yield toolCall(`c${round}`); })()
						: (async function* () { yield usage(1000); yield toolCall(`c${round}`); })();
			return meterRoundTokens(stream, budget, opts.price);
		};
		// The endpoint's options for a sandbox kit: no time bound, only the round cap.
		const retry = budgetedRetry({ answerBy: undefined as number | undefined }, budget);
		const out = await runTurnLoop({ messages: [{ role: "user", content: "build it" }], attempt: attempt as never, kit: kit(ran), maxRounds: 5, retry });
		for await (const _ of out) void _;
		return { sent, ran };
	}

	it("a round that crosses the budget is followed by the closing round, which tells the model to say so", async () => {
		const { sent, ran } = await runTask(1500);
		expect(sent.map((s) => s.choice)).toEqual(["auto", "auto", "none"]);
		expect(ran).toEqual(["c0", "c1"]);
		expect(String(sent[2].last)).toContain("Today's budget for long tasks on this account is used up.");
	});

	it("with budget to spare the task runs to its round cap", async () => {
		const { sent } = await runTask(1_000_000);
		expect(sent.filter((s) => s.choice !== "none")).toHaveLength(5);
	});

	it("each round after the first ends its tool result on the task's meter, which the next round replaces rather than keeps", async () => {
		const { sent } = await runTask(1_000_000);
		const open = sent.filter((s) => s.choice !== "none");
		// Round one has spent nothing, so it carries no meter; it ends on the person's request.
		expect(open[0].last).toBe("build it");
		// The person's request stays the last user turn on every round: the meter adds no message of its own.
		expect(open.map((s) => s.lastUser)).toEqual(Array(5).fill("build it"));
		expect(String(open[1].last)).toMatch(/\n\nTask meter: round 2 of 5,/);
		expect(String(open[1].last).split("\n\n").pop()).toBe(
			"Task meter: round 2 of 5, 1,000 tokens spent on this task, 999,000 of the account's 8,550,000 daily long-task tokens left, 0 min 0 s of 15 min 0 s used. Leave room to answer: the task stops calling tools at whichever limit it reaches first. Do not mention this meter."
		);
		expect(String(open[4].last)).toContain("round 5 of 5, 4,000 tokens spent on this task, 996,000 of");
		expect(String(open[4].last)).not.toContain("round 4 of 5");
		// The meter is never part of the transcript: the closing round ends on the closing message alone.
		const closing = sent.find((s) => s.choice === "none");
		expect(String(closing?.last)).not.toContain("Task meter");
	});

	// $10 in and $50 out per million: a round of 800 prompt and 200 completion tokens costs $0.018.
	const price: ModelPrice = { inputUsdPerM: 10, outputUsdPerM: 50 };

	it("on a priced model the meter states what the task has spent and its dollar limit", async () => {
		const { sent } = await runTask(1_000_000, { price, usdCeiling: 1 });
		const open = sent.filter((s) => s.choice !== "none");
		expect(String(open[1].last)).toContain("Task meter: round 2 of 5, 1,000 tokens spent on this task (about $0.02 of its $1.00 limit), 999,000 of");
		expect(String(open[4].last)).toContain("4,000 tokens spent on this task (about $0.07 of its $1.00 limit)");
	});

	it("a round that reaches the dollar limit is followed by the closing round, which names the limit", async () => {
		// Two rounds cost $0.036, past a $0.03 limit; the account has tokens to spare.
		const { sent, ran } = await runTask(1_000_000, { price, usdCeiling: 0.03 });
		expect(sent.map((s) => s.choice)).toEqual(["auto", "auto", "none"]);
		expect(ran).toEqual(["c0", "c1"]);
		expect(String(sent[2].last)).toContain("This task reached its spending limit of $0.03, so it stopped there.");
		expect(String(sent[2].last)).not.toContain("Today's budget");
	});

	it("on a model priced nowhere the dollar limit cannot trip and the meter states no spend", async () => {
		const { sent } = await runTask(1_000_000, { usdCeiling: 0.000_001 });
		const open = sent.filter((s) => s.choice !== "none");
		expect(open).toHaveLength(5);
		expect(String(open[1].last)).toContain("1,000 tokens spent on this task, 999,000 of");
		expect(String(open[1].last)).not.toContain("$");
	});

	it("the task's finished totals carry its spend only when a round was priced", async () => {
		const priced = (await longTaskTurnBudget({ user: visitor, ...task }, { spent: async () => ({ used: 0 }), record: async () => {}, usdCeiling: undefined }))!;
		priced.spend(1000, 0.25);
		expect(priced.totals()).toEqual({ rounds: 0, tokens: 1000, usd: 0.25 });
		const unpriced = (await longTaskTurnBudget({ user: visitor, ...task }, { spent: async () => ({ used: 0 }), record: async () => {}, usdCeiling: undefined }))!;
		unpriced.spend(1000);
		expect(unpriced.totals()).toEqual({ rounds: 0, tokens: 1000 });
	});

	it("the meter counts the task's own clock", async () => {
		let t = NOW;
		const budget = (await longTaskTurnBudget({ user: visitor, ...task }, { now: () => t, spent: async () => ({ used: 0 }), record: async () => {} }))!;
		t += 3 * 60_000 + 10_000;
		budget.spend(52_300);
		expect(budget.meter(3, 30)).toContain("round 4 of 30, 52,300 tokens spent on this task, 8,497,700 of the account's 8,550,000 daily long-task tokens left, 3 min 10 s of 15 min 0 s used.");
	});
});
