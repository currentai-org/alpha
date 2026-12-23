/**
 * With MODEL_GATEWAY_USES_SIGN_IN on, each person sees the models the gateway lists for them, and only for
 * as long as it does. The real registry shaping runs against a stand-in gateway that answers /models by the
 * bearer token it is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
	// Set before the imports run: models.ts reads its gateway address once.
	cfg: { OPENAI_BASE_URL: "https://gateway.test/v1", MODEL_ALLOWLIST: "*", MODEL_GATEWAY_USES_SIGN_IN: "true" } as Record<string, string>,
	/** person → why their token cannot be had */
	ended: new Map<string, string>(),
}));

vi.mock("$lib/chat/server/config", () => ({
	config: new Proxy(H.cfg, { get: (t, p) => (typeof p === "string" ? (t[p] ?? "") : undefined) }),
	ready: Promise.resolve(),
}));
vi.mock("$app/env", () => ({ building: true, dev: false, browser: false, version: "test" }));
vi.mock("$lib/chat/server/flags", () => ({
	refreshFlags: async () => {},
	whenFlagsPolled: () => false,
	ensureFlagsPolled: async () => {},
	flagEnabledForUser: async () => false,
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
}));
vi.mock("$lib/chat/server/data/models-snapshot.json", () => ({ default: { fetchedAt: "", baseURL: "", entries: [] } }));
vi.mock("$lib/chat/server/personToken", async () => {
	const { SignInTokenError } = await import("$lib/chat/server/signInTokenError");
	return {
		personAccessToken: async (userId: string) => {
			const code = H.ended.get(userId);
			if (code) throw new SignInTokenError(code as "sign_in_required");
			return `token-${userId}`;
		},
	};
});

import { GET } from "../../../routes/chat/api/gateway-models/+server";
import * as shared from "./models";
import { summariseForContinue } from "./continueSummary";
import { branchedConversation } from "./openWebUiImport/__tests__/alphaFixture";
import { getEffectiveModels } from "./localModels";
import { enterGatewayPerson, forgetPersonLists, gatewayProblem, gatewayProblemNow, LIST_FRESH_MS, PAGE_ASKS_EVERY_MS } from "./personModels";
import { gatewayPersonRefusal, requireGatewayAccess } from "./gatewayRefusal";
import { runWithRequestContext } from "./requestContext";
import { requestCanServe, requestDefaultModel, requestModels, requestTaskModel } from "./requestModels";

const GATEWAY = H.cfg.OPENAI_BASE_URL;

/** What the gateway lists, by bearer token: ids, or a status it answers with instead. */
const lists = new Map<string, string[] | number>();
const asked: string[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	forgetPersonLists();
	lists.clear();
	H.ended.clear();
	asked.length = 0;
	delete H.cfg.TASK_MODEL;
	delete H.cfg.MODELS;
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		expect(url).toBe(`${GATEWAY}/models`);
		const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
		asked.push(token);
		const listed = lists.get(token) ?? 401;
		return typeof listed === "number"
			? new Response("{}", { status: listed })
			: Response.json({ data: listed.map((id) => ({ id })) });
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** What one request from this person sees. */
const visit = (who: string | undefined) =>
	runWithRequestContext(async () => {
		await enterGatewayPerson(who ? { betterAuthUserId: who } : undefined);
		return {
			ids: requestModels().map((m) => m.id),
			effective: (await getEffectiveModels({} as App.Locals)).map((m) => m.id),
			chat: requestDefaultModel()?.id,
			task: requestTaskModel()?.id,
			problem: gatewayProblem(),
			canServe: requestCanServe(),
		};
	});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("a person's models", () => {
	it("are the ones the gateway lists for them, never another person's", async () => {
		lists.set("token-ada", ["org/a", "org/shared"]).set("token-ben", ["org/b", "org/shared"]);
		const [ada, ben] = await Promise.all([visit("ada"), visit("ben")]);
		expect(ada).toMatchObject({ ids: ["org/a", "org/shared"], effective: ["org/a", "org/shared"], chat: "org/a", canServe: true });
		expect(ben).toMatchObject({ ids: ["org/b", "org/shared"], effective: ["org/b", "org/shared"], chat: "org/b" });
		// From the cache, too.
		expect((await visit("ada")).ids).toEqual(["org/a", "org/shared"]);
		expect((await visit("ben")).ids).toEqual(["org/b", "org/shared"]);
		expect(asked.sort()).toEqual(["token-ada", "token-ben"]);
	});

	it("never reach the shared registry, so a guest sees none and is asked to sign in", async () => {
		lists.set("token-ada", ["org/a"]);
		await visit("ada");
		expect(shared.models).toEqual([]);
		expect(await visit(undefined)).toMatchObject({ ids: [], canServe: false, problem: "sign_in_required" });
	});

	it("follow the gateway without a restart: a model added or withdrawn shows once the list is due", async () => {
		lists.set("token-ada", ["org/a", "org/old"]);
		expect((await visit("ada")).ids).toEqual(["org/a", "org/old"]);
		lists.set("token-ada", ["org/a", "org/new"]);
		later(LIST_FRESH_MS - 1);
		expect((await visit("ada")).ids).toEqual(["org/a", "org/old"]);
		later(1);
		expect((await visit("ada")).ids).toEqual(["org/a", "org/new"]);
	});

	it("are asked for once when many of their requests arrive together", async () => {
		lists.set("token-ada", ["org/a"]);
		await Promise.all(Array.from({ length: 10 }, () => visit("ada")));
		expect(asked).toEqual(["token-ada"]);
	});

	it("are all served by the gateway, whatever host a MODELS override names", async () => {
		H.cfg.MODELS = JSON.stringify([
			{ id: "org/a", displayName: "Named A", endpoints: [{ type: "openai", model: {}, baseURL: "https://elsewhere.test/v1" }] },
		]);
		lists.set("token-ada", ["org/a"]);
		await runWithRequestContext(async () => {
			await enterGatewayPerson({ betterAuthUserId: "ada" });
			expect(requestModels().map((m) => m.displayName)).toEqual(["Named A"]); // the override was read
			expect(requestModels().flatMap((m) => m.endpoints?.map((e) => e.baseURL))).toEqual([GATEWAY]);
		});
	});

	it("include the side-call model when it is theirs, and their first model stands in when it is not", async () => {
		H.cfg.TASK_MODEL = "org/task";
		lists.set("token-ada", ["org/a", "org/task"]).set("token-ben", ["org/b"]);
		expect((await visit("ada")).task).toBe("org/task");
		expect(await visit("ben")).toMatchObject({ task: "org/b", problem: undefined });
	});
});

describe("a chat summary, run for real from the summary code to the wire", () => {
	const summarise = (who: string) =>
		runWithRequestContext(async () => {
			await enterGatewayPerson({ betterAuthUserId: who });
			return summariseForContinue(branchedConversation({ title: "" }), undefined, undefined);
		});
	const posts: { token: string | null; model: string }[] = [];
	beforeEach(() => {
		posts.length = 0;
		H.cfg.OPENAI_API_KEY = "fixture-shared-key";
		const listing = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
			if (!String(url).endsWith("/chat/completions")) return listing(String(url), init);
			expect(String(url)).toBe(`${GATEWAY}/chat/completions`);
			const { model } = JSON.parse(String(init?.body)) as { model: string };
			posts.push({ token: new Headers(init?.headers).get("authorization"), model });
			const chunk = { id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "In short." }, finish_reason: "stop" }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		});
	});
	afterEach(() => {
		delete H.cfg.OPENAI_API_KEY;
	});

	it("goes to the gateway as the person whose chat it is, on a model from their own list", async () => {
		lists.set("token-ada", ["org/a"]).set("token-ben", ["org/b"]);
		expect(await Promise.all([summarise("ada"), summarise("ben")])).toEqual(["In short.", "In short."]);
		expect(posts.sort((a, b) => a.model.localeCompare(b.model))).toEqual([
			{ token: "Bearer token-ada", model: "org/a" },
			{ token: "Bearer token-ben", model: "org/b" },
		]);
	});

	it("is not sent at all once their sign-in has ended, though their last list is still held", async () => {
		lists.set("token-ada", ["org/a"]);
		await visit("ada");
		H.ended.set("ada", "sign_in_required");
		expect(await summarise("ada")).toBe("");
		expect(posts).toEqual([]);
	});
});

describe("an open page asking for its person's models", () => {
	const ask = (who: string) =>
		runWithRequestContext(async () => {
			await enterGatewayPerson({ betterAuthUserId: who });
			return (await GET({} as Parameters<typeof GET>[0])).json();
		});

	it("sees a change at the gateway the next time it asks", async () => {
		lists.set("token-ada", ["org/a", "org/old"]);
		expect(await ask("ada")).toEqual({ problem: null, models: ["org/a", "org/old"] });
		lists.set("token-ada", ["org/a"]);
		later(PAGE_ASKS_EVERY_MS);
		expect(await ask("ada")).toEqual({ problem: null, models: ["org/a"] });
	});

	it("is told that the sign-in has ended even while the list is still fresh", async () => {
		lists.set("token-ada", ["org/a"]);
		await ask("ada");
		H.ended.set("ada", "sign_in_required");
		expect((await ask("ada")).problem).toBe("sign_in_required");
	});
});

describe("a person the gateway will not answer", () => {
	it("keeps the models on screen, is told why, and is let back in within seconds of access returning", async () => {
		lists.set("token-ada", ["org/a"]);
		await visit("ada");
		lists.set("token-ada", 401);
		later(LIST_FRESH_MS);
		expect(await visit("ada")).toMatchObject({ ids: ["org/a"], problem: "gateway_refused" });
		lists.set("token-ada", ["org/a"]);
		later(5_000);
		expect(await visit("ada")).toMatchObject({ ids: ["org/a"], problem: undefined });
	});

	it("is let back in at once after signing in again", async () => {
		lists.set("token-ada", ["org/a"]);
		H.ended.set("ada", "sign_in_required");
		expect((await visit("ada")).problem).toBe("sign_in_required");
		H.ended.delete("ada");
		expect(await visit("ada")).toMatchObject({ ids: ["org/a"], problem: undefined });
	});

	it("is told apart by cause: signed out, provider down, refused, unreachable, or given nothing", async () => {
		H.ended.set("out", "sign_in_required").set("idp", "sign_in_unavailable");
		lists.set("token-refused", 403).set("token-down", 503).set("token-none", []);
		const problems = await Promise.all(["out", "idp", "refused", "down", "none"].map(async (who) => (await visit(who)).problem));
		expect(problems).toEqual(["sign_in_required", "sign_in_unavailable", "gateway_refused", "gateway_unavailable", "no_models"]);
	});

	it("cannot start a turn on a list read before their sign-in ended", async () => {
		lists.set("token-ada", ["org/a"]);
		await visit("ada");
		H.ended.set("ada", "sign_in_required"); // the list is still fresh
		await runWithRequestContext(async () => {
			await enterGatewayPerson({ betterAuthUserId: "ada" });
			expect(gatewayProblem()).toBeUndefined();
			expect(await gatewayProblemNow()).toBe("sign_in_required");
			await expect(requireGatewayAccess("org/a")).rejects.toMatchObject({ status: 401, body: { reason: "sign_in_required" } });
			// Their own machine's model is not the gateway's to refuse.
			await expect(requireGatewayAccess("local:0123456789abcdef01234567:llama")).resolves.toBeUndefined();
		});
		// And the page's next look at their models says so, without waiting for the list to be due.
		expect((await visit("ada")).problem).toBe("sign_in_required");
	});
});

describe("a gateway refusal during a turn", () => {
	const refused = (status: number, code?: string, header?: string) =>
		gatewayPersonRefusal(Object.assign(new Error("x"), { status, code, headers: new Headers(header ? { "otari-error-code": header } : {}) }))?.reason;

	it("is named for what it is, and a spent budget keeps its own message", () => {
		expect(refused(401, "sign_in_required")).toBe("sign_in_required");
		expect(refused(401, "invalid_api_key")).toBe("gateway_refused");
		expect(refused(403)).toBe("gateway_refused");
		expect(refused(404)).toBe("model_withdrawn");
		expect(refused(403, undefined, "budget_exceeded")).toBeUndefined();
		expect(refused(429)).toBeUndefined();
		expect(refused(500)).toBeUndefined();
	});
});

describe("with the setting off", () => {
	it("nothing is per person: no list is asked for, nothing is refused, and the shared registry is read", async () => {
		H.cfg.MODEL_GATEWAY_USES_SIGN_IN = "";
		try {
			await runWithRequestContext(async () => {
				await enterGatewayPerson({ betterAuthUserId: "ada" });
				expect(asked).toEqual([]);
				expect(gatewayProblem()).toBeUndefined();
				expect(requestModels()).toBe(shared.models);
				await expect(requireGatewayAccess("org/a")).resolves.toBeUndefined();
				expect(gatewayPersonRefusal(Object.assign(new Error("x"), { status: 401 }))).toBeNull();
			});
		} finally {
			H.cfg.MODEL_GATEWAY_USES_SIGN_IN = "true";
		}
	});
});
