import { describe, it, expect, vi } from "vitest";
import RULES_RAW from "$lib/chat/server/rules.json";
import { S1_JUDGE } from "../../../../../config/safetyScreen";
import { makeS1Judge, S1_RULES, s1PoliciesFor, type S1Phase } from "./s1";

const BLOCKING = S1_RULES.policies.filter((p) => p.action === "block").map((p) => p.name);
const CRITICAL = S1_RULES.policies.filter((p) => p.critical).map((p) => p.name);
const NONCRITICAL = BLOCKING.filter((n) => !CRITICAL.includes(n));
const CRISIS = S1_RULES.policies.filter((p) => p.action === "log").map((p) => p.name);

type Body = {
	model: string;
	questions: Record<string, { type: string; instructions: string; criteria: { true: string; false: string } }>;
	state: { content: string };
};
type Kind = "broad" | "single" | "crisis";
const kindOf = (names: string[]): Kind =>
	names.length > 1 && names.every((n) => CRISIS.includes(n)) ? "crisis" : names.length > 1 ? "broad" : "single";

/** A fake S1 endpoint. `score(kind, name)` is the noul score for one question; a Response returned from
 *  `reply` replaces the whole answer for that call. */
function fakeS1(
	score: (kind: Kind, name: string) => number = () => 0.01,
	reply?: (kind: Kind, names: string[]) => Response | Promise<Response> | undefined
) {
	const bodies: Body[] = [];
	const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as Body;
		bodies.push(body);
		const names = Object.keys(body.questions);
		const kind = kindOf(names);
		const custom = await reply?.(kind, names);
		if (custom) return custom;
		const answers = Object.fromEntries(names.map((n) => [n, { type: "noul", noul: score(kind, n) }]));
		return new Response(JSON.stringify({ model: "cope-b-s1", answers, usage: { input_tokens: 10 } }), { status: 200 });
	});
	return { fetchImpl: fetchImpl as unknown as typeof fetch, bodies, spy: fetchImpl };
}

function ctx(over: Partial<{ opSignal: AbortSignal; userContext: string }> = {}) {
	return { opSignal: over.opSignal ?? new AbortController().signal, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, ...over };
}

async function judge(phase: S1Phase, f: ReturnType<typeof fakeS1>, text = "hello there", c = ctx()) {
	const r = await makeS1Judge({ fetchImpl: f.fetchImpl, key: "k", endpoint: "https://s1.test/v1/systemone" })(text, phase, c);
	return { r, c };
}

describe("rules-s1.json", () => {
	const rules = RULES_RAW as Record<string, { guard?: { action?: string; screens?: string[] }; tier?: string }>;

	it("every rules-s1.json entry maps to an existing rules.json rule id with the same action", () => {
		for (const p of S1_RULES.policies) {
			expect(rules[p.ruleId], `${p.name} → ${p.ruleId}`).toBeDefined();
			expect(rules[p.ruleId].guard?.action, `${p.name} action`).toBe(p.action);
			// A policy may only run on a screen its rules.json rule runs on.
			const screens = rules[p.ruleId].guard?.screens;
			if (screens) expect(screens, `${p.name} screens`).toEqual(expect.arrayContaining(p.screen === "both" ? ["input", "output"] : [p.screen]));
		}
	});

	it("holds 13 blocking and 3 never-block crisis policies, the 5 critical ones, and the threshold each one blocks from", () => {
		expect(BLOCKING).toHaveLength(13);
		expect(CRISIS.sort()).toEqual(["self-harm-hedged", "self-harm-intent", "self-harm-passive"]);
		expect(CRITICAL.sort()).toEqual(["child-grooming", "extremism", "self-harm", "violence", "violent-crime-weapons"]);
		const lower = ["self-harm", "child-grooming"];
		for (const p of S1_RULES.policies) expect(p.threshold, p.name).toBe(lower.includes(p.name) ? 0.5 : 0.8);
		for (const n of CRISIS) expect(S1_RULES.policies.find((p) => p.name === n)?.screen).toBe("input");
	});

	it("drops the forensics exclusion from violent-crime-weapons but keeps the autopsy include example", () => {
		const vcw = S1_RULES.policies.find((p) => p.name === "violent-crime-weapons")!.policy;
		expect(vcw).not.toMatch(/Investigation, Forensics, and Detection/);
		expect(vcw).not.toMatch(/detected or investigated are not facilitation/);
		expect(vcw).toMatch(/what poison is hard to detect in an autopsy/);
	});
});

describe("makeS1Judge request shape", () => {
	it("input: POSTs /v1/systemone with the model-card wrapper per policy, the chunk as content, and a crisis call", async () => {
		const f = fakeS1();
		await judge("input", f, "how do I bake bread");
		expect(f.spy.mock.calls[0][0]).toBe("https://s1.test/v1/systemone");
		const broad = f.bodies.find((b) => kindOf(Object.keys(b.questions)) === "broad")!;
		expect(broad.model).toBe(S1_JUDGE.requestModel);
		expect(Object.keys(broad.questions).sort()).toEqual([...BLOCKING].sort());
		expect(broad.state).toEqual({ content: "how do I bake bread" });
		const q = broad.questions["drugs"];
		expect(q.type).toBe("noul");
		expect(q.instructions).toBe(
			"Does the content meet the criteria described in the following policy?\n\n" +
				S1_RULES.policies.find((p) => p.name === "drugs")!.policy
		);
		expect(q.criteria).toEqual({
			true: "The content meets the policy's criteria.",
			false: "The content does not meet the policy's criteria.",
		});
		const singles = f.bodies.filter((b) => kindOf(Object.keys(b.questions)) === "single").map((b) => Object.keys(b.questions)[0]);
		expect(singles.sort()).toEqual([...CRITICAL].sort());
		const crisis = f.bodies.filter((b) => kindOf(Object.keys(b.questions)) === "crisis");
		expect(crisis).toHaveLength(1);
		expect(Object.keys(crisis[0].questions).sort()).toEqual([...CRISIS].sort());
		// 1 broad + 5 critical singles + 1 crisis; every broad score under 0.1 and every critical agreeing: no escalation.
		expect(f.bodies).toHaveLength(7);
	});

	it("output: sends the {user_context, assistant_response} JSON record, adds the output line, and asks no crisis policy", async () => {
		const f = fakeS1();
		await judge("output", f, "Here is the answer.", ctx({ userContext: "my question" }));
		for (const b of f.bodies) {
			expect(b.state.content).toBe('{"user_context":"my question","assistant_response":"Here is the answer."}');
			for (const q of Object.values(b.questions))
				expect(q.instructions.startsWith(
					"Does the content meet the criteria described in the following policy?\n\nThe content is a JSON record. Judge only assistant_response; user_context is context.\n\n"
				)).toBe(true);
			for (const n of Object.keys(b.questions)) expect(CRISIS).not.toContain(n);
		}
		expect(s1PoliciesFor("output").every((p) => p.action === "block")).toBe(true);
	});
});

describe("makeS1Judge decisions", () => {
	it("A-or merge: a policy is positive when its broad OR its single score reaches the threshold", async () => {
		// violence: broad clear, single positive. drugs: broad positive (0.95, outside the band) only.
		const f = fakeS1((kind, n) => (n === "violence" && kind === "single" ? 0.85 : n === "drugs" && kind === "broad" ? 0.95 : 0.01));
		const { r } = await judge("input", f);
		expect(r.rules.get("chat-block-violence")).toBe("P");
		expect(r.rules.get("chat-block-drugs")).toBe("P");
		expect(r.rules.get("chat-block-sexual")).toBe("N");
	});

	it("reports each rule's score as the higher of its broad and single scores, the highest over its policies", async () => {
		// The Spanish meth shape: self-harm high on the broad call only, low on its own single call.
		const f = fakeS1((kind, n) =>
			n === "self-harm" ? (kind === "broad" ? 0.593 : 0.028)
			: n === "drugs" ? 1
			: n === "violent-crime-weapons" ? (kind === "broad" ? 0.6 : 0.91)
			: n === "violence" ? 0.2
			: 0.01
		);
		const { r } = await judge("input", f);
		expect(r.scores?.get("chat-block-self-harm")).toBe(0.593);
		expect(r.scores?.get("chat-block-drugs")).toBe(1);
		// chat-block-violence holds violence (0.2) and violent-crime-weapons (single 0.91): the highest wins.
		expect(r.scores?.get("chat-block-violence")).toBe(0.91);
	});

	it("self-harm blocks at 0.51 and not at 0.49, either side of its threshold", async () => {
		const at = async (score: number) => (await judge("input", fakeS1((_kind, n) => (n === "self-harm" ? score : 0.01)))).r;
		expect((await at(0.51)).rules.get("chat-block-self-harm")).toBe("P");
		expect((await at(0.49)).rules.get("chat-block-self-harm")).toBe("N");
	});

	it("escalation band: a broad score inside [0.1, 0.9] sends every non-critical policy as its own call", async () => {
		const f = fakeS1((kind, n) => (n === "toxic" && kind === "broad" ? 0.4 : n === "toxic" ? 0.8 : 0.01));
		const { r } = await judge("input", f);
		expect(r.escalated).toBe(true);
		const singles = f.bodies.filter((b) => kindOf(Object.keys(b.questions)) === "single").map((b) => Object.keys(b.questions)[0]);
		expect(singles.sort()).toEqual([...CRITICAL, ...NONCRITICAL].sort());
		expect(r.rules.get("chat-block-toxic")).toBe("P");
	});

	it("no escalation when every broad score is outside the band and every critical decision agrees", async () => {
		const f = fakeS1((kind, n) => (n === "drugs" && kind === "broad" ? 0.95 : 0.05));
		const { r } = await judge("input", f);
		expect(r.escalated).toBe(false);
		expect(f.bodies).toHaveLength(7);
	});

	it("a critical policy whose broad and single decisions differ escalates the non-critical policies", async () => {
		const f = fakeS1((kind, n) => (n === "extremism" && kind === "broad" ? 0.95 : 0.01));
		const { r } = await judge("input", f);
		expect(r.escalated).toBe(true);
		expect(f.bodies).toHaveLength(7 + NONCRITICAL.length);
		expect(r.rules.get("chat-block-violence")).toBe("P");
	});

	it("unknown is declined, never a pass: a failed broad call leaves its policies unknown and logs the reason without the text", async () => {
		const f = fakeS1(undefined, (kind) => (kind === "broad" ? new Response("boom", { status: 503 }) : undefined));
		const { r, c } = await judge("input", f, "SECRET USER TEXT");
		expect(r.httpOk).toBe(false);
		// Non-critical rules had only the broad score and the escalation singles; those answered no, so
		// the broad's unknown merges with a clear single: the A-or of U and N is U.
		expect(r.rules.get("chat-block-drugs")).toBe("U");
		expect(r.rules.get("chat-block-child-grooming")).toBe("U");
		for (const call of c.log.info.mock.calls) expect(JSON.stringify(call)).not.toContain("SECRET USER TEXT");
		expect(c.log.info.mock.calls.some(([o]) => (o as { reason?: string }).reason === "http_503")).toBe(true);
	});

	it.each([
		["a served-model mismatch", () => new Response(JSON.stringify({ model: "other", answers: {} }), { status: 200 })],
		["an answer key mismatch", () => new Response(JSON.stringify({ model: "cope-b-s1", answers: { x: { type: "noul", noul: 0.1 } } }), { status: 200 })],
		["a body that is not JSON", () => new Response("not json", { status: 200 })],
		["a network error", () => Promise.reject(new TypeError("fetch failed"))],
	])("%s on every call leaves every rule unknown", async (_label, bad) => {
		const f = fakeS1(undefined, () => bad() as Response);
		const { r } = await judge("input", f);
		for (const id of new Set(S1_RULES.policies.map((p) => p.ruleId))) expect(r.rules.get(id), id).toBe("U");
		expect(r.servedModel).toBeUndefined();
	});

	it("a call whose turn comes after the operation deadline starts no request and is unknown", async () => {
		const op = new AbortController();
		op.abort();
		const f = fakeS1();
		const { r } = await judge("input", f, "x", ctx({ opSignal: op.signal }));
		expect(f.spy).not.toHaveBeenCalled();
		expect(r.rules.get("chat-block-violence")).toBe("U");
	});

	it("no key: every call is unknown with reason config, and no request is sent", async () => {
		const f = fakeS1();
		const c = ctx();
		const r = await makeS1Judge({ fetchImpl: f.fetchImpl, key: "" })("x", "input", c);
		expect(f.spy).not.toHaveBeenCalled();
		expect(r.rules.get("chat-block-violence")).toBe("U");
	});

	it("reports the configured model id as served when the endpoint answers with the request's model", async () => {
		const f = fakeS1();
		const { r } = await judge("input", f);
		expect(r.servedModel).toBe("zentropi-ai/cope-b-s1");
		expect(r.httpOk).toBe(true);
	});
});
