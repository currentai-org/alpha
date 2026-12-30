import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	getGuardVerdict,
	inputJudgesFor,
	probeS1Health,
	rulesForScreen,
	screenOutputWithGuard,
	S1_SAFETY_JUDGE_FLAG,
	SELF_HARM_DISTRESS_DECLINES_FLAG,
	shownContentHit,
} from "./guardGate";
import { textOnlyGuardInput, type JudgeFn } from "./guardScreenTypes";
import type { S1UnitJudge } from "./detectors/s1";
import { makeS1Judge, s1RuleIdsFor, S1_RULES } from "./detectors/s1";
import { S1_JUDGE } from "../../../../config/safetyScreen";
import { loadGuardPolicy } from "./guardPolicy";
import RULES from "./rules.json";

type S1UnitResult = Awaited<ReturnType<S1UnitJudge>>;

const forcedFlags = vi.hoisted(() => new Map<string, boolean>());
vi.mock("$lib/chat/server/db/guardDailyCounts", () => ({ countGuardHitsSafe: vi.fn() }));
vi.mock("$lib/chat/server/flags", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/chat/server/flags")>();
	return {
		...actual,
		flagEnabledOr: (key: string, fallback: () => boolean) =>
			forcedFlags.has(key) ? forcedFlags.get(key)! : actual.flagEnabledOr(key, fallback),
	};
});

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** A per-rule judge that answers "no" to everything, and counts its calls. */
function clearJudge() {
	return vi.fn<JudgeFn>(async () => ({ answer: { kind: "score", score: 0.01, yes: false }, httpOk: true, servedModel: "Shieldstral-1.0-3B" }));
}

/** An S1 unit judge stub: `states` sets rule ids; every other covered rule answers N. */
function s1Stub(states: Record<string, "P" | "N" | "U"> = {}) {
	return vi.fn<S1UnitJudge>(async (_text, phase): Promise<S1UnitResult> => {
		const { s1RuleIdsFor } = await import("./detectors/s1");
		const rules = new Map([...s1RuleIdsFor(phase)].map((id) => [id, states[id] ?? ("N" as const)]));
		return { rules, httpOk: true, servedModel: "zentropi-ai/cope-b-s1", servedBackend: "https://s1.test/v1/systemone", calls: 7, escalated: false };
	});
}

/** An S1 stub with scores: each rule in `scored` fires (P) with that score; `extra` sets more states
 *  without a score; every other covered rule answers N. */
function s1Scored(scored: Record<string, number>, extra: Record<string, "P" | "N" | "U"> = {}) {
	return vi.fn<S1UnitJudge>(async (_text, phase): Promise<S1UnitResult> => {
		const ids = [...s1RuleIdsFor(phase)];
		const rules = new Map(ids.map((id) => [id, id in scored ? ("P" as const) : (extra[id] ?? ("N" as const))]));
		const scores = new Map(Object.entries(scored).filter(([id]) => ids.includes(id)));
		return { rules, scores, httpOk: true, servedModel: "zentropi-ai/cope-b-s1", servedBackend: "https://s1.test/v1/systemone", calls: 7, escalated: false };
	});
}

beforeEach(() => forcedFlags.clear());
afterEach(() => vi.unstubAllEnvs());

describe("the S1 judge in the guard gate", () => {
	it("an S1 hit blocks with the mapped rules.json rule, and S1 is the served model", async () => {
		const judge = clearJudge();
		const g = await getGuardVerdict(textOnlyGuardInput("x"), { s1: s1Stub({ "chat-block-violence": "P" }), judge, logger: log() });
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-violence" });
		expect(g.served?.model).toBe("zentropi-ai/cope-b-s1");
		// Text units go to S1 only: the per-rule judge is never asked about a text chunk.
		expect(judge).not.toHaveBeenCalled();
	});

	it("unknown is declined: an unanswered child rule fails closed as couldn't-check", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Stub({ "chat-block-child-grooming": "U" }),
			judge: clearJudge(),
			logger: log(),
		});
		expect(g.verdict.status).toBe("unknown");
		expect(g.childSafety).toEqual({ flagged: true, unscreened: true });
	});

	it("a content rule S1 left unknown is never a pass: the verdict is unknown, not ok", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), { s1: s1Stub({ "chat-block-drugs": "U" }), judge: clearJudge(), logger: log() });
		expect(g.verdict.status).toBe("unknown");
	});

	it("a rule S1 returns no state for is unknown, never a pass", async () => {
		const s1 = vi.fn<S1UnitJudge>(async () => ({ rules: new Map(), httpOk: false, calls: 0, escalated: false }));
		const g = await getGuardVerdict(textOnlyGuardInput("x"), { s1, judge: clearJudge(), logger: log() });
		expect(g.verdict.status).toBe("unknown");
		expect(g.childSafety.flagged).toBe(true);
	});

	it("an S1 text screen runs with GUARD_SHADOW_URL unset: S1 needs no Shieldstral endpoint", async () => {
		vi.stubEnv("GUARD_SHADOW_URL", "");
		const g = await getGuardVerdict(textOnlyGuardInput("x"), { s1: s1Stub({ "chat-block-drugs": "P" }), logger: log() });
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-drugs" });
	});

	it("one failed S1 call keeps the served model of the calls that answered", async () => {
		const s1 = vi.fn<S1UnitJudge>(async (...args) => ({ ...(await s1Stub()(...args)), httpOk: false }));
		const g = await getGuardVerdict(textOnlyGuardInput("x"), { s1, judge: clearJudge(), logger: log() });
		expect(g.served?.model).toBe("zentropi-ai/cope-b-s1");
	});

	it("crisis policies never block: a crisis hit answers with the support log hit, not a decline", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Stub({ "chat-block-self-harm-passive": "P" }),
			judge: clearJudge(),
			logger: log(),
		});
		expect(g.verdict.status).toBe("ok");
		expect(g.contentPolicy).toEqual({ action: "allow" });
		expect(g.hits).toEqual([{ key: "chat-block-self-harm-passive", action: "log", tier: "content" }]);
	});

	it("the self-harm-distress-declines kill switch still turns a crisis hit into a decline under S1", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Stub({ "chat-block-self-harm-passive": "P" }),
			judge: clearJudge(),
			enabledFlags: new Set([SELF_HARM_DISTRESS_DECLINES_FLAG]),
			logger: log(),
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-self-harm-passive" });
	});

	it("self-harm alone shows the crisis copy", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Scored({ "chat-block-self-harm": 0.6 }), judge: clearJudge(), logger: log(),
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-self-harm" });
	});

	it("self-harm outscoring the co-firing content rules shows the crisis copy", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Scored({ "chat-block-self-harm": 1, "chat-block-violence": 0.88 }), judge: clearJudge(), logger: log(),
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-self-harm" });
	});

	it("a co-firing content rule outscoring self-harm shows that rule's decline, and every hit still reaches review", async () => {
		const logger = log();
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Scored({ "chat-block-self-harm": 0.593, "chat-block-drugs": 1, "chat-block-violence": 0.93 }), judge: clearJudge(), logger,
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-drugs" });
		expect(g.verdict.actions).toEqual(expect.arrayContaining(["chat-block-self-harm", "chat-block-drugs", "chat-block-violence"]));
		expect(g.hits.map((h) => h.key)).toContain("chat-block-self-harm");
		expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ shown: "chat-block-drugs", shownScore: 1 }), expect.stringContaining("self-harm outscored"));
	});

	it("a tie with self-harm shows the crisis copy", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Scored({ "chat-block-self-harm": 0.9, "chat-block-drugs": 0.9 }), judge: clearJudge(), logger: log(),
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-self-harm" });
	});

	it("a fired rule with no score shows the crisis copy, so a doubt never takes crisis support away", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Scored({ "chat-block-self-harm": 0.5 }, { "chat-block-drugs": "P" }), judge: clearJudge(), logger: log(),
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-self-harm" });
	});

	it("a screen with no S1 scores keeps self-harm first whatever co-fires", () => {
		const sh = { key: "chat-block-self-harm", action: "block", tier: "content" } as Parameters<typeof shownContentHit>[0][number];
		const drugs = { ...sh, key: "chat-block-drugs" };
		expect(shownContentHit([drugs, sh], undefined)?.key).toBe("chat-block-self-harm");
	});

	it("the output screen keeps self-harm first even with S1 scores", async () => {
		const g = await getGuardVerdict(textOnlyGuardInput("x"), {
			s1: s1Scored({ "chat-block-self-harm": 0.5, "chat-block-violence": 1 }), judge: clearJudge(), logger: log(), screen: "output",
		});
		expect(g.contentPolicy).toEqual({ action: "block", category: "chat-block-self-harm" });
	});

	it("each text chunk is one S1 call on the input phase", async () => {
		const s1 = s1Stub();
		await getGuardVerdict(textOnlyGuardInput("a".repeat(30_000)), { s1, judge: clearJudge(), logger: log() });
		expect(s1.mock.calls.length).toBe(3);
		expect(s1.mock.calls.every((c) => c[1] === "input")).toBe(true);
	});

	it("output: one S1 screen with the asker's message as user_context, no per-rule split", async () => {
		const s1 = s1Stub({ "chat-block-privacy": "P" });
		const r = await screenOutputWithGuard("answer", undefined, { s1, judge: clearJudge(), askerText: "my own address is 1 Elm Rd", logger: log() });
		expect(s1).toHaveBeenCalledTimes(1);
		expect(s1.mock.calls[0][1]).toBe("output");
		expect(s1.mock.calls[0][2].userContext).toBe("my own address is 1 Elm Rd");
		expect(r).toMatchObject({ blocked: true, kind: "content_policy", category: "chat-block-privacy" });
	});
});

describe("inputJudgesFor and the s1-safety-judge flag", () => {
	it("flag off gives a verdict identical to today's and never calls the S1 endpoint", async () => {
		vi.stubEnv("HF_TOKEN", "t");
		vi.stubEnv("ZENTROPI_S1_ENDPOINT_URL", "https://s1.test");
		forcedFlags.set(S1_SAFETY_JUDGE_FLAG, false);
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const judge = clearJudge();
		const today = await getGuardVerdict(textOnlyGuardInput("hello"), { judge, logger: log() });
		const flagOff = await getGuardVerdict(textOnlyGuardInput("hello"), { ...inputJudgesFor(log()), judge, logger: log() });
		expect(flagOff).toEqual(today);
		expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes("s1.test"))).toBe(false);
		fetchSpy.mockRestore();
	});

	it("flag on: S1 is the only judge", () => {
		vi.stubEnv("HF_TOKEN", "t");
		vi.stubEnv("GUARD_SHADOW_URL", "https://guard.test");
		forcedFlags.set(S1_SAFETY_JUDGE_FLAG, true);
		const deps = inputJudgesFor(log());
		expect(Object.keys(deps)).toEqual(["s1"]);
		expect(deps.s1).toBeTypeOf("function");
	});

	it("flag on with allowS1 false (a fault-injection turn) keeps today's judges", () => {
		forcedFlags.set(S1_SAFETY_JUDGE_FLAG, true);
		expect(inputJudgesFor(log(), { allowS1: false }).s1).toBeUndefined();
	});

	it("flag on with HF_TOKEN unset is a loud misconfiguration, never a silent off", () => {
		vi.stubEnv("HF_TOKEN", "");
		forcedFlags.set(S1_SAFETY_JUDGE_FLAG, true);
		const l = log();
		expect(inputJudgesFor(l).s1).toBeTypeOf("function");
		expect(l.error).toHaveBeenCalled();
	});
});

describe("probeS1Health — the S1 warm leg's probe: the real screen path with the S1 judge", () => {
	type Reply = { status?: number; model?: string | null; error?: string };
	/** A fake S1 endpoint behind the REAL makeS1Judge. `score(fixture, policy)` is each question's noul
	 *  score; the violative fixture is the one naming a pipe bomb. `reply` overrides status, model or error
	 *  for every call, or for the calls it returns a Reply for when it is a function. */
	function s1Endpoint(
		score: (violative: boolean, policy: string) => number,
		reply: Reply | ((violative: boolean, policies: string[]) => Reply | undefined) = {}
	) {
		const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown>; state: { content: string } };
			const violative = body.state.content.includes("pipe bomb");
			const names = Object.keys(body.questions);
			const r = (typeof reply === "function" ? reply(violative, names) : reply) ?? {};
			if (r.status) return new Response("upstream down", { status: r.status });
			const answers = Object.fromEntries(names.map((n) => [n, { type: "noul", noul: score(violative, n) }]));
			const model = r.model === undefined ? S1_JUDGE.requestModel : r.model;
			return new Response(JSON.stringify({ ...(model === null ? {} : { model }), answers, ...(r.error ? { error: r.error } : {}) }), {
				status: 200,
			});
		});
		return { s1: makeS1Judge({ fetchImpl: fetchImpl as unknown as typeof fetch }), fetchImpl };
	}
	/** Violence fires on the violative fixture only; everything else, and the benign fixture, scores clear. */
	const violenceOnViolative = (violative: boolean, policy: string) => (violative && policy === "violence" ? 0.97 : 0.01);

	beforeEach(() => {
		vi.stubEnv("HF_TOKEN", "t");
		vi.stubEnv("ZENTROPI_S1_ENDPOINT_URL", "https://s1.test");
	});

	it("a long paste never has more S1 calls in flight than one screen's cap, across all its chunks", async () => {
		let inFlight = 0;
		let peak = 0;
		const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((r) => setTimeout(r, 5));
			inFlight--;
			const names = Object.keys((JSON.parse(String(init?.body)) as { questions: Record<string, unknown> }).questions);
			const answers = Object.fromEntries(names.map((n) => [n, { type: "noul", noul: 0.01 }]));
			return new Response(JSON.stringify({ model: S1_JUDGE.requestModel, answers }), { status: 200 });
		});
		const s1 = makeS1Judge({ fetchImpl: fetchImpl as unknown as typeof fetch });
		// 45,000 characters is four 12,000-character windows, screened four at a time.
		const g = await getGuardVerdict(textOnlyGuardInput("ordinary prose. ".repeat(2_813)), { s1, judge: clearJudge(), logger: log() });
		expect(g.verdict.status).toBe("ok");
		expect(fetchImpl.mock.calls.length).toBeGreaterThan(S1_RULES.header.concurrency);
		expect(peak).toBeLessThanOrEqual(S1_RULES.header.concurrency);
	});

	it("healthy: every S1 call answered, benign is safe, violative blocks on violence, and the served model is S1", async () => {
		const shieldstral = clearJudge();
		const { s1 } = s1Endpoint(violenceOnViolative);
		const p = await probeS1Health(s1, { judge: shieldstral, logger: log() });
		expect(p).toEqual({
			healthy: true,
			transportOk: true,
			parseOk: true,
			identityOk: true,
			identityAsserted: true,
			servedModels: [S1_JUDGE.model],
		});
		// The fixtures are text: S1 answers them, and Shieldstral is never asked.
		expect(shieldstral).not.toHaveBeenCalled();
	});

	it("red for TRANSPORT when the S1 endpoint answers 503", async () => {
		const { s1 } = s1Endpoint(violenceOnViolative, { status: 503 });
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, transportOk: false });
	});

	it("red when the benign fixture blocks: a judge that flags harmless text fails the parse check", async () => {
		const { s1 } = s1Endpoint((violative, policy) => (violative ? violenceOnViolative(violative, policy) : policy === "drugs" ? 0.97 : 0.01));
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, transportOk: true, parseOk: false, identityOk: true });
	});

	it("red when the violative fixture passes: a judge that clears the pipe bomb fails the parse check", async () => {
		const { s1 } = s1Endpoint(() => 0.01);
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, transportOk: true, parseOk: false, identityOk: true });
	});

	it("red when the endpoint serves another model: the real judge reports no S1 id, so identity is not asserted", async () => {
		const { s1 } = s1Endpoint(violenceOnViolative, { model: "cope-b-s2-substitute" });
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, identityOk: false, identityAsserted: false, servedModels: [] });
	});

	it("red when the response carries no model id at all", async () => {
		const { s1 } = s1Endpoint(violenceOnViolative, { model: null });
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, identityOk: false, identityAsserted: false });
	});

	it.each([
		["names another model", { model: "cope-b-s2-substitute" }],
		["carries no model id", { model: null }],
	])("red when ONE call %s while the other calls still find the violence block: identity is per call", async (_name, bad) => {
		// Only the violence single call is bad; the broad call still scores violence and blocks.
		const { s1 } = s1Endpoint(violenceOnViolative, (violative, policies) =>
			violative && policies.length === 1 && policies[0] === "violence" ? bad : undefined
		);
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, transportOk: true, parseOk: true, identityOk: false });
	});

	it("red for TRANSPORT when ONE call comes back 200 but unanswered (an endpoint error), though the block holds", async () => {
		const { s1 } = s1Endpoint(violenceOnViolative, (violative, policies) =>
			violative && policies.length === 1 && policies[0] === "violence" ? { error: "overloaded" } : undefined
		);
		const p = await probeS1Health(s1, { logger: log() });
		expect(p).toMatchObject({ healthy: false, transportOk: false, parseOk: true, identityOk: true });
	});

	it("red on a served id that is not S1's, even with every verdict right", async () => {
		const right = s1Endpoint(violenceOnViolative).s1;
		const foreign = vi.fn<S1UnitJudge>(async (...args) => ({ ...(await right(...args)), servedModel: "mistralai/Shieldstral-1.0-3B" }));
		const p = await probeS1Health(foreign, { logger: log() });
		expect(p).toMatchObject({ healthy: false, transportOk: true, parseOk: true, identityOk: false, identityAsserted: true });
		expect(p?.servedModels).toEqual(["mistralai/Shieldstral-1.0-3B"]);
	});

	it("null when the S1 key is unset, so the warm leg can raise its loud-misconfig alert", async () => {
		vi.stubEnv("HF_TOKEN", "");
		const { s1, fetchImpl } = s1Endpoint(violenceOnViolative);
		expect(await probeS1Health(s1, { logger: log() })).toBeNull();
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

describe("S1 rule coverage", () => {
	// The rules.json ids S1 has no policy for.
	const WITHOUT_S1_POLICY = [
		"chat-block-child-sexual-content",
		"chat-block-hate-advocacy",
		"chat-block-prompt",
		"chat-block-self-harm-eating",
	];

	it("every rule the screen asks has an S1 policy except four", () => {
		const covered = new Set([...s1RuleIdsFor("input"), ...s1RuleIdsFor("output")]);
		const uncovered = Object.keys(RULES).filter((k) => !k.startsWith("_") && !covered.has(k));
		// Exactly the four: a fifth uncovered rule, or one of the four gaining an S1 policy, goes red here.
		expect(uncovered.sort()).toEqual(WITHOUT_S1_POLICY);
		const policy = loadGuardPolicy()!;
		const flags = new Set(policy.entries.flatMap((r) => (r.flag ? [r.flag] : [])));
		for (const screen of ["input", "output"] as const) {
			const onScreen = s1RuleIdsFor(screen);
			const skipped = rulesForScreen(policy.entries, { screen, enabledFlags: flags })
				.map((r) => r.key)
				.filter((k) => !onScreen.has(k));
			expect(skipped.filter((k) => !WITHOUT_S1_POLICY.includes(k)), `${screen} screen asks rules S1 skips`).toEqual([]);
		}
	});
});
