import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Dispatcher } from "undici";

const SECRET = "made-up-shared-value";
const HEADER = "x-publicai-origin-secret";
const GATEWAY = "https://gateway.example.test";
const OTHER = "https://models.example.org";

// Every connection of our own pools goes to one local server, which is told the address that was asked for.
// The pools' own `dispatch` is replaced, so the interceptors and undici's redirect handling run as they are.
const wire = vi.hoisted(() => ({ base: "" }));
vi.mock("undici", async (original) => {
	const undici = await original<typeof import("undici")>();
	class LocalAgent extends undici.Agent {
		override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
			const given = opts.headers ?? {};
			const asked = String(opts.origin);
			const headers = Array.isArray(given) ? [...given, "x-asked", asked] : { ...given, "x-asked": asked };
			return super.dispatch({ ...opts, origin: wire.base, headers } as never, handler);
		}
	}
	return { ...undici, Agent: LocalAgent };
});

const settings = vi.hoisted((): Record<string, string> => ({}));
vi.mock("$lib/chat/server/config", async (original) => {
	const real = await original<typeof import("$lib/chat/server/config")>();
	return { ...real, config: new Proxy(real.config, { get: (target, key) => settings[String(key)] ?? Reflect.get(target, key) }) };
});

// The adapter reads its settings straight from the environment, and its gate is a flag plus the host's key.
vi.mock("$env/dynamic/private", async (original) => {
	const real = await original<{ env: Record<string, string | undefined> }>();
	return { ...real, env: new Proxy(real.env, { get: (target, key) => settings[String(key)] ?? Reflect.get(target, key) }) };
});
vi.mock("../../../routes/folkways-adapter/flag", () => ({ adapterGate: async () => null, mistralCallerAuthorized: () => true }));
// models.ts loads its list on import unless the app is being built; the test below asks for it.
vi.mock("$app/env", () => ({ building: true, dev: false, browser: false, version: "test" }));

import { logger } from "$lib/chat/server/logger";
import { postChatCompletion } from "./chatRequest";
import { classifyWithClef } from "./clefClassify";
import { roleCapableDeployment } from "./endpoints/openai/apertusStrictLane";
import { backendForDeployment } from "./endpoints/openai/gatewayDeployments";
import { gatewaySpendByUser } from "./gatewaySpend";
import { localEndpointFetch } from "./localEndpointFetch";
import { createOpenAIClient } from "./openaiClient";
import { checkRoles, topologyFromRegistry } from "./inferenceTopology";
import { probeMistralModelList, resetMistralVersions } from "./mistralVersions";
import { gatewayFetch, upstreamFetch } from "./upstreamFetch";
import { forwardUpstream } from "../../../routes/folkways-adapter/observe";
import { proxyUpstreamGet } from "../../../routes/folkways-adapter/upstreamGet";
import { POST as mistralAdapter } from "../../../routes/folkways-adapter/mistral/v1/chat/completions/+server";

type Seen = { asked: string; path: string; headers: IncomingHttpHeaders };
let server: Server;
const seen: Seen[] = [];
const plain = vi.fn<typeof fetch>();

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = req.url ?? "";
		seen.push({ asked: String(req.headers["x-asked"]), path, headers: req.headers });
		req.resume();
		req.on("end", () => {
			if (path === "/away") return res.writeHead(307, { location: `${OTHER}/v1/models` }).end();
			if (path === "/near") return res.writeHead(307, { location: "/v1/models" }).end();
			if (path === "/refuse") return res.writeHead(403).end("no");
			if (path === "/cut") return res.destroy();
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [], choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	wire.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});

beforeEach(() => {
	seen.length = 0;
	plain.mockReset().mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } }));
	vi.stubGlobal("fetch", plain);
	set("PUBLICAI_ORIGIN_SECRET", SECRET);
	set("PUBLICAI_ORIGIN_HOSTS", "gateway.example.test, router.example.test");
	set("MISTRAL_CHAT_BASE_URL", "https://router.example.test/v1");
	set("MISTRAL_CHAT_API_KEY", "made-up-key");
});
afterEach(() => vi.unstubAllGlobals());

const set = (key: string, value: string) => void (settings[key] = value);
const message = { model: "m", messages: [{ role: "user" as const, content: "hello" }] };

const CALLERS: Record<string, (base: string) => Promise<unknown>> = {
	"a chat round, title, search decision or tool choice (the SDK client)": async (base) =>
		(await createOpenAIClient({ baseURL: `${base}/v1`, apiKey: "k", timeout: 5_000 })).chat.completions.create(message),
	"a routing or math call (postChatCompletion)": (base) =>
		postChatCompletion(`${base}/v1`, message, {}, { headers: { "content-type": "application/json" } }),
	"the draft classifier": (base) => classifyWithClef("hello", { url: `${base}/v1/clef`, apiKey: "k", model: "clef" }).catch(() => null),
	"the strict lane's deployment list": (base) => roleCapableDeployment("swiss-ai/apertus-v1.5-70b", `${base}/v1`, "k"),
	"the serving record's deployment list": (base) => backendForDeployment("id", { baseURL: `${base}/v1`, authorization: "Bearer k" }),
	"the spend report": (base) =>
		gatewaySpendByUser(["u"], { MODEL_GATEWAY_SENDS_USER: "true", OPENAI_BASE_URL: `${base}/v1`, OPENAI_API_KEY: "k" }),
	"the model list at boot": async (base) => {
		set("OPENAI_BASE_URL", `${base}/v1`);
		vi.resetModules();
		await (await import("./models")).bootModels().catch(() => null);
	},
	"the check that each role's model is served": (base) => {
		const lanes = [{ name: "gateway", baseURL: `${base}/v1`, keyEnv: "OPENAI_API_KEY", listsModels: true, apiKey: "k" }];
		const registry = [{ id: "m", endpoints: [{ baseURL: `${base}/v1` }] }];
		return checkRoles(topologyFromRegistry(registry, lanes, { defaultChat: "m", task: "m", comparePanel: ["m"] }, "develop"), lanes, new Map());
	},
	"the Mistral version list": async (base) => {
		set("MISTRAL_CHAT_BASE_URL", `${base}/v1`);
		resetMistralVersions();
		await probeMistralModelList();
	},
	"the adapter's chat route": (base) =>
		forwardUpstream({ upstreamBaseUrl: `${base}/v1`, upstreamApiKey: "k", upstreamBillTo: "" } as Parameters<typeof forwardUpstream>[0], message),
	"the adapter's list routes": (base) => {
		set("FOLKWAYS_CATALOG_BASE_URL", `${base}/v1`);
		return proxyUpstreamGet(new Request("http://app.test/folkways-adapter/v1/models"), "/models");
	},
	"the adapter's Mistral route": (base) => {
		set("FOLKWAYS_MISTRAL_UPSTREAM_BASE_URL", `${base}/v1`);
		return mistralAdapter({
			request: new Request("http://app.test/folkways-adapter/mistral/v1/chat/completions", { method: "POST", body: JSON.stringify(message) }),
		});
	},
};

describe("the gateway's extra header", () => {
	for (const [name, call] of Object.entries(CALLERS)) {
		it(`${name}: sent to the gateway`, async () => {
			await call(GATEWAY);
			expect(seen.length).toBeGreaterThan(0);
			for (const s of seen) expect(s).toMatchObject({ asked: GATEWAY, headers: { [HEADER]: SECRET } });
			// The adapter's Mistral route also posts a trace elsewhere, by plain fetch.
			expect(plain.mock.calls.map(([url]) => new URL(url instanceof Request ? url.url : url).origin)).not.toContain(GATEWAY);
			for (const [, init] of plain.mock.calls) expect(new Headers(init?.headers).get(HEADER)).toBeNull();
		});

		it(`${name}: never sent to another host`, async () => {
			await call(OTHER).catch(() => null);
			expect(plain).toHaveBeenCalled();
			expect(seen).toEqual([]);
			for (const [, init] of plain.mock.calls) expect(new Headers(init?.headers).get(HEADER)).toBeNull();
		});
	}

	it("is sent on the kept-open connection to the Mistral router too", async () => {
		await upstreamFetch("https://router.example.test/v1/models");
		expect(seen).toMatchObject([{ asked: "https://router.example.test", headers: { [HEADER]: SECRET } }]);
	});

	it("is not sent to the Mistral lane's host when that host is not listed", async () => {
		set("MISTRAL_CHAT_BASE_URL", `${OTHER}/v1`);
		await upstreamFetch(`${OTHER}/v1/models`);
		expect(seen).toHaveLength(1);
		expect(seen[0].headers[HEADER]).toBeUndefined();
	});

	it("stays behind when the gateway redirects to another host, and goes along within the gateway", async () => {
		await gatewayFetch(`${GATEWAY}/away`, { headers: { authorization: "Bearer k" } });
		expect(seen.map((s) => [s.asked, s.headers[HEADER], s.headers.authorization])).toEqual([
			[GATEWAY, SECRET, "Bearer k"],
			[OTHER, undefined, undefined],
		]);
		seen.length = 0;
		await gatewayFetch(`${GATEWAY}/near`);
		expect(seen.map((s) => [s.asked, s.headers[HEADER]])).toEqual([
			[GATEWAY, SECRET],
			[GATEWAY, SECRET],
		]);
	});

	it.each([
		["plain http", "http://gateway.example.test/v1/models"],
		["a longer host that ends in the gateway's name", "https://evil-gateway.example.test/v1/models"],
		["a host that starts with the gateway's name", "https://gateway.example.test.example.org/v1/models"],
		["the gateway's name as a user name", "https://gateway.example.test@models.example.org/v1/models"],
	])("is not sent to %s", async (_, url) => {
		await gatewayFetch(url);
		expect(seen).toEqual([]);
		expect(plain).toHaveBeenCalledOnce();
		expect(new Headers(plain.mock.calls[0][1]?.headers).get(HEADER)).toBeNull();
	});

	it("is not sent to a person's own endpoint, even one that names the gateway", async () => {
		set("PUBLICAI_ORIGIN_HOSTS", "8.8.8.8");
		await localEndpointFetch("https://8.8.8.8/v1/models");
		expect(seen).toHaveLength(1);
		expect(seen[0].headers[HEADER]).toBeUndefined();
		await gatewayFetch("https://8.8.8.8/v1/models");
		expect(seen[1].headers[HEADER]).toBe(SECRET);
	});

	it.each([
		["the secret", "PUBLICAI_ORIGIN_SECRET"],
		["the hosts", "PUBLICAI_ORIGIN_HOSTS"],
	])("without %s, a call is the plain fetch it was", async (_, key) => {
		set(key, "");
		const init = { headers: { a: "b" } };
		await gatewayFetch(`${GATEWAY}/v1/models`, init);
		expect(plain.mock.calls).toEqual([[`${GATEWAY}/v1/models`, init]]);
		expect(seen).toEqual([]);
	});

	it("is in no log line and no error when the gateway refuses or drops the call", async () => {
		const lines: unknown[] = [];
		for (const level of ["info", "warn", "error"] as const)
			vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => void lines.push(args)) as never);
		const client = await createOpenAIClient({ baseURL: GATEWAY, apiKey: "k", timeout: 5_000 });
		const errors: unknown[] = [];
		for (const path of ["/refuse", "/cut"]) errors.push(await client.post(path).catch((e: unknown) => e));
		await classifyWithClef("hello", { url: `${GATEWAY}/cut?`, apiKey: "k", model: "clef" }).catch((e: unknown) => errors.push(e));
		expect(seen.every((s) => s.headers[HEADER] === SECRET)).toBe(true);
		expect(errors).toHaveLength(3);
		const { inspect } = await import("node:util");
		expect(inspect([errors, lines], { depth: 12, showHidden: true })).not.toContain(SECRET);
		vi.restoreAllMocks();
	});
});
