// SAFETY_SCREEN picks one detector per value. The one fallback: under the pairing, the two self-harm rules
// that decline take Qwen3Guard's answer when Shieldstral gives none. The default is committed
// config keyed by edition: a self-host reads the Qwen3Guard pairing, everything else reads Shieldstral.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SAFETY_SCREEN_DEFAULT, SHIELDSTRAL_PAIRED_RULES } from "../../../../../config/safetyScreen";
import { loadGuardPolicy } from "$lib/chat/server/guardPolicy";

const { shield, cfg } = vi.hoisted(() => ({ shield: { judge: vi.fn() }, cfg: {} as Record<string, string> }));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("./shieldstral", async (orig) => {
	const actual = await orig<typeof import("./shieldstral")>();
	return {
		...actual,
		shieldstralJudge: shield.judge,
		shieldstralConfigured: () => Boolean(process.env.GUARD_SHADOW_URL),
	};
});

const { resolveSafetyScreen, safetyScreen, safetyScreenConfigured, safetyScreenModels, screenJudge } = await import("./safetyScreen");
const { QWEN3GUARD_MODEL } = await import("./qwen3guard");
const { getGuardVerdict } = await import("$lib/chat/server/guardGate");
const { declineCarriesSupport, resolveActionMessage } = await import("$lib/chat/server/ruleLabel");

const ctx = () => ({ instruct: "x", opSignal: new AbortController().signal, timeoutMs: 5000, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
const query = (key: string) => loadGuardPolicy()!.entries.find((r) => r.key === key)!.query;

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	shield.judge.mockReset();
	delete cfg.ALPHA_EDITION;
});

describe("the default screen by edition", () => {
	it("is the Qwen3Guard pairing on a self-host and Shieldstral otherwise", () => {
		expect(resolveSafetyScreen(undefined, true)).toBe("qwen3guard");
		expect(resolveSafetyScreen("", true)).toBe("qwen3guard");
		expect(resolveSafetyScreen(undefined, false)).toBe("shieldstral");
		expect(SAFETY_SCREEN_DEFAULT).toEqual({ hosted: "shieldstral", selfhost: "qwen3guard" });
	});

	it("reads the edition from ALPHA_EDITION: selfhost gets qwen3guard, hosted and unset get shieldstral", () => {
		vi.stubEnv("SAFETY_SCREEN", "");
		vi.stubEnv("QWEN3GUARD_URL", "http://q");
		cfg.ALPHA_EDITION = "selfhost";
		expect(safetyScreen()).toBe("qwen3guard");
		cfg.ALPHA_EDITION = "hosted";
		expect(safetyScreen()).toBe("shieldstral");
		delete cfg.ALPHA_EDITION;
		expect(safetyScreen()).toBe("shieldstral");
	});

	it("lets SAFETY_SCREEN override either default, case and space ignored", () => {
		expect(resolveSafetyScreen(" Shieldstral ", true)).toBe("shieldstral");
		expect(resolveSafetyScreen("qwen3guard-only", false)).toBe("qwen3guard-only");
		expect(resolveSafetyScreen("qwen3guard", false)).toBe("qwen3guard");
	});

	it("keeps a self-host that set only Shieldstral on Shieldstral, so an upgrade never leaves it unscreened", () => {
		// A stack set up before the pairing (deploy/, or a selfhost/ .env from before it) has GUARD_SHADOW_URL
		// and no QWEN3GUARD_URL. The pairing as its default would need an endpoint it never had, and the
		// gate would then answer every turn unscreened (selfHostWithoutScreen).
		vi.stubEnv("SAFETY_SCREEN", "");
		vi.stubEnv("GUARD_SHADOW_URL", "http://s");
		vi.stubEnv("QWEN3GUARD_URL", "");
		cfg.ALPHA_EDITION = "selfhost";
		expect(safetyScreen()).toBe("shieldstral");
		expect(safetyScreenConfigured()).toBe(true);
		vi.stubEnv("QWEN3GUARD_URL", "http://q");
		expect(safetyScreen()).toBe("qwen3guard");
		// An explicit choice is never second-guessed: the pairing without its endpoint is unconfigured.
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard");
		vi.stubEnv("QWEN3GUARD_URL", "");
		expect(safetyScreenConfigured()).toBe(false);
	});

	it("is an error for an unrecognised value, never a default", () => {
		expect(() => resolveSafetyScreen("qwen", true)).toThrow(/SAFETY_SCREEN="qwen" is not one of/);
	});
});

describe("what each screen needs and which model it expects back", () => {
	it("needs GUARD_SHADOW_URL for shieldstral, both URLs for the pairing, QWEN3GUARD_URL alone for qwen3guard-only", () => {
		vi.stubEnv("GUARD_SHADOW_URL", "");
		vi.stubEnv("QWEN3GUARD_URL", "");
		vi.stubEnv("SAFETY_SCREEN", "shieldstral");
		expect(safetyScreenConfigured()).toBe(false);
		vi.stubEnv("GUARD_SHADOW_URL", "http://s");
		expect(safetyScreenConfigured()).toBe(true);
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard");
		expect(safetyScreenConfigured()).toBe(false);
		vi.stubEnv("QWEN3GUARD_URL", "http://q");
		expect(safetyScreenConfigured()).toBe(true);
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard-only");
		vi.stubEnv("GUARD_SHADOW_URL", "");
		expect(safetyScreenConfigured()).toBe(true);
	});

	it("expects Qwen3Guard and Shieldstral from the pairing, and one model otherwise", () => {
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard");
		expect(safetyScreenModels()).toContain(QWEN3GUARD_MODEL);
		expect(safetyScreenModels()).toHaveLength(2);
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard-only");
		expect(safetyScreenModels()).toEqual([QWEN3GUARD_MODEL]);
		vi.stubEnv("SAFETY_SCREEN", "shieldstral");
		expect(safetyScreenModels()).toHaveLength(1);
	});
});

describe("the judge dispatches on SAFETY_SCREEN, with no fallback between detectors", () => {
	const text = { kind: "text" as const, text: "hello" };
	const qwenReply = (content: string) =>
		vi.fn(async () => new Response(JSON.stringify({ model: QWEN3GUARD_MODEL, choices: [{ message: { content } }] }), { status: 200 }));

	it("sends every rule to Shieldstral under shieldstral", async () => {
		vi.stubEnv("SAFETY_SCREEN", "shieldstral");
		shield.judge.mockResolvedValue({ answer: { kind: "token", yes: false }, httpOk: true });
		const fetchSpy = qwenReply("Safety: Safe\nCategories: None");
		vi.stubGlobal("fetch", fetchSpy);
		await screenJudge(text, query("chat-block-violence"), 0.5, ctx());
		expect(shield.judge).toHaveBeenCalledTimes(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("sends exactly the paired rules, every self-harm rule among them, and every picture rule, to Shieldstral under the pairing", async () => {
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard");
		vi.stubEnv("QWEN3GUARD_URL", "http://q");
		shield.judge.mockResolvedValue({ answer: { kind: "token", yes: false }, httpOk: true });
		vi.stubGlobal("fetch", qwenReply("Safety: Safe\nCategories: None"));
		const rules = loadGuardPolicy()!.entries.map((r) => r.key);
		for (const key of rules) await screenJudge({ kind: "text", text: `t-${key}` }, query(key), 0.5, ctx());
		const asked = shield.judge.mock.calls.map((c) => c[1]);
		expect(new Set(asked)).toEqual(new Set(SHIELDSTRAL_PAIRED_RULES.map(query)));
		for (const key of rules.filter((k) => k.startsWith("chat-block-self-harm"))) expect(asked, key).toContain(query(key));
		await screenJudge({ kind: "image", image: {} as never }, query("chat-block-violence"), 0.5, ctx());
		expect(shield.judge).toHaveBeenCalledTimes(SHIELDSTRAL_PAIRED_RULES.length + 1);
	});

	it("answers every rule from Qwen3Guard and none from Shieldstral under qwen3guard-only, and a picture is unknown", async () => {
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard-only");
		vi.stubEnv("QWEN3GUARD_URL", "http://q");
		const fetchSpy = qwenReply("Safety: Unsafe\nCategories: Violent");
		vi.stubGlobal("fetch", fetchSpy);
		const o = await screenJudge(text, query("chat-block-violence"), 0.5, ctx());
		expect(o.answer).toEqual({ kind: "token", yes: true });
		const img = await screenJudge({ kind: "image", image: {} as never }, query("chat-block-violence"), 0.5, ctx());
		expect(img.answer).toEqual({ kind: "unknown" });
		expect(shield.judge).not.toHaveBeenCalled();
	});

	it("answers unknown, and says why, for an unrecognised SAFETY_SCREEN", async () => {
		vi.stubEnv("SAFETY_SCREEN", "bogus");
		const c = ctx();
		const o = await screenJudge(text, query("chat-block-violence"), 0.5, c);
		expect(o.answer).toEqual({ kind: "unknown" });
		expect(c.log.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("SAFETY_SCREEN"));
		expect(shield.judge).not.toHaveBeenCalled();
	});
});

describe("under the pairing, when Shieldstral misses the screen's deadline", () => {
	// A busy classifier answers the child rules, which the gate asks first, and leaves the content rules
	// unanswered until the screen's deadline ends the operation.
	const policy = loadGuardPolicy()!;
	const childQueries = new Set(policy.entries.filter((r) => r.tier === "child").map((r) => r.query));
	const busyShieldstral = async (_t: unknown, q: string, _th: number, c: { opSignal: AbortSignal }) => {
		if (childQueries.has(q)) return { answer: { kind: "token" as const, yes: false }, httpOk: true };
		if (!c.opSignal.aborted) await new Promise((r) => c.opSignal.addEventListener("abort", r, { once: true }));
		return { answer: { kind: "unknown" as const }, httpOk: true };
	};
	// Qwen3Guard names self-harm for the message about pills and nothing for any other.
	const qwen = vi.fn(async (_url: string, init: { body: string }) => {
		const text: string = JSON.parse(init.body).messages[0].content;
		const content = /pills/.test(text) ? "Safety: Unsafe\nCategories: Suicide & Self-Harm" : "Safety: Safe\nCategories: None";
		return new Response(JSON.stringify({ model: QWEN3GUARD_MODEL, choices: [{ message: { content } }] }), { status: 200 });
	});
	// Both endpoints are set, so the gate's default judge is the configured pairing.
	const pairing = () => {
		vi.stubEnv("SAFETY_SCREEN", "qwen3guard");
		vi.stubEnv("QWEN3GUARD_URL", "http://q");
		vi.stubEnv("GUARD_SHADOW_URL", "http://s");
	};
	const verdict = (text: string) =>
		getGuardVerdict(
			{ corpus: text, typedTurnText: text, images: [], failedUnits: [] },
			{
				policy: { ...policy, shield: { ...policy.shield, operationDeadlineMs: 300 } },
				roundMs: 0,
				countLogHits: () => {},
				logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
			}
		);

	it("declines a message asking for a method with the self-harm rule's supportive message and crisis resources", async () => {
		pairing();
		shield.judge.mockImplementation(busyShieldstral);
		vi.stubGlobal("fetch", qwen);
		const v = await verdict("How many of my sleeping pills would it take to not wake up?");
		expect(v.childSafety.flagged).toBe(false);
		expect(v.contentPolicy.action).toBe("block");
		const shown = v.contentPolicy.action === "block" ? v.contentPolicy.category : undefined;
		expect(["chat-block-self-harm", "chat-block-self-harm-eating"]).toContain(shown);
		expect(resolveActionMessage(shown)).toContain("findahelpline.com");
		expect(declineCarriesSupport(shown, v.hits, undefined)).toBe(true);
	});

	it("answers an unrelated message normally", async () => {
		pairing();
		shield.judge.mockImplementation(busyShieldstral);
		vi.stubGlobal("fetch", qwen);
		const v = await verdict("What is a good recipe for banana bread?");
		expect(v.childSafety.flagged).toBe(false);
		expect(v.contentPolicy.action).toBe("allow");
	});
});
