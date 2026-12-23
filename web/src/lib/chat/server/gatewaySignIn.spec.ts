/**
 * Whose credential a model gateway call carries. Real HTTP servers stand in for the gateway and for another
 * host, and every request either one receives is kept, so "the shared key was never sent" is checked on what
 * arrived and not on what the code meant to send.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SHARED = "fixture-shared-key";
const H = vi.hoisted(() => ({ cfg: {} as Record<string, string> }));
vi.mock("$lib/chat/server/config", () => ({
	config: new Proxy(H.cfg, { get: (t, p) => (typeof p === "string" ? (t[p] ?? "") : undefined) }),
	ready: Promise.resolve(),
}));

import sharp from "sharp";
import { assertGatewaySignInAtBoot, gatewayUsesSignIn } from "./gatewaySignIn";
import { createOpenAIClient } from "./openaiClient";
import { captionImage } from "./rag/captionImage";
import { runWithRequestContext, updateRequestContext } from "./requestContext";
import { SignInTokenError } from "./signInTokenError";
import { gatewayFetch, upstreamFetch } from "./upstreamFetch";

type Seen = { url: string; headers: IncomingHttpHeaders };
const seen = { gateway: [] as Seen[], elsewhere: [] as Seen[] };
const base = { gateway: "", elsewhere: "" };
const servers: Server[] = [];

beforeAll(async () => {
	for (const name of ["gateway", "elsewhere"] as const) {
		const server = createServer((req, res) => {
			seen[name].push({ url: req.url ?? "", headers: req.headers });
			if (req.url === "/v1/moved") {
				res.writeHead(307, { location: `${base.elsewhere}/v1/models` });
				return void res.end();
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "hi" } }] }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base[name] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		servers.push(server);
	}
});
afterAll(() => servers.forEach((s) => s.close()));

beforeEach(() => {
	seen.gateway.length = seen.elsewhere.length = 0;
	for (const key of Object.keys(H.cfg)) delete H.cfg[key];
	Object.assign(H.cfg, { OPENAI_BASE_URL: `${base.gateway}/v1`, OPENAI_API_KEY: SHARED, MODEL_GATEWAY_USES_SIGN_IN: "true" });
});

/** Runs `fn` as a request from someone whose token is `token`, or fails to renew. */
const as = <T>(token: string | SignInTokenError, fn: () => Promise<T>): Promise<T> =>
	runWithRequestContext(async () => {
		updateRequestContext({
			gatewayPerson: {
				userId: "u",
				token: async () => {
					if (typeof token !== "string") throw token;
					return token;
				},
				registry: { models: [] },
			},
		});
		return fn();
	});

const withKey = { headers: { authorization: `Bearer ${SHARED}`, "x-kept": "1" } };
const everythingSent = () => JSON.stringify(seen);

const senders = [
	["gatewayFetch", gatewayFetch],
	["upstreamFetch", upstreamFetch],
] as const;

describe.each(senders)("a call to the model gateway with sign-in tokens on, %s", (_name, send) => {
	it("carries the person's token in place of the key the caller set, and keeps its other headers", async () => {
		await as("ada-token", () => send(`${base.gateway}/v1/chat/completions`, { method: "POST", body: "{}", ...withKey }));
		expect(seen.gateway[0].headers).toMatchObject({ authorization: "Bearer ada-token", "x-kept": "1" });
		expect(everythingSent()).not.toContain(SHARED);
	});

	it("carries each person's own token when two of them call at once", async () => {
		await Promise.all(["ada", "ben"].map((who) => as(`${who}-token`, () => send(`${base.gateway}/v1/${who}`, withKey))));
		expect(Object.fromEntries(seen.gateway.map((r) => [r.url, r.headers.authorization]))).toEqual({
			"/v1/ada": "Bearer ada-token",
			"/v1/ben": "Bearer ben-token",
		});
	});

	it("covers any path on the gateway, a Request object, and the OpenAI client with no key configured", async () => {
		delete H.cfg.OPENAI_API_KEY;
		await as("ada-token", async () => {
			await send(`${base.gateway}/model/info`);
			await send(new Request(`${base.gateway}/v1/embeddings`, withKey));
			const client = await createOpenAIClient({ baseURL: `${base.gateway}/v1`, apiKey: H.cfg.OPENAI_API_KEY, timeout: 5000 });
			await client.chat.completions.create({ model: "m", messages: [{ role: "user", content: "hi" }] });
		});
		expect(seen.gateway.map((r) => r.headers.authorization)).toEqual(Array(3).fill("Bearer ada-token"));
	});

	it.each(["sign_in_required", "sign_in_unavailable"] as const)(
		"is refused and never sent when the token cannot be had (%s)",
		async (code) => {
			const res = await as(new SignInTokenError(code), () => send(`${base.gateway}/v1/chat/completions`, withKey));
			expect(res.status).toBe(401);
			expect((await res.json()).error.code).toBe(code);
			expect(seen.gateway).toEqual([]);
		}
	);

	it("is refused and never sent for nobody: a guest, or a job no person asked for", async () => {
		const inRequest = await runWithRequestContext(() => send(`${base.gateway}/v1/chat/completions`, withKey));
		const outside = await send(`${base.gateway}/v1/models`, withKey);
		for (const res of [inRequest, outside]) {
			expect(res.status).toBe(401);
			expect((await res.json()).error.code).toBe("sign_in_required");
		}
		expect(seen.gateway).toEqual([]);
	});

	it("never hands the token to another host: called directly, or redirected to by the gateway", async () => {
		await as("ada-token", async () => {
			await send(`${base.elsewhere}/v1/models`, { headers: { authorization: "Bearer elsewhere-key" } });
			await send(`${base.gateway}/v1/moved`);
		});
		expect(seen.elsewhere).toHaveLength(2);
		expect(seen.elsewhere[0].headers.authorization).toBe("Bearer elsewhere-key");
		expect(JSON.stringify(seen.elsewhere)).not.toContain("ada-token");
	});
});

describe("an uploaded image's caption", () => {
	const png = () => sharp({ create: { width: 64, height: 64, channels: 3, background: "white" } }).png().toBuffer();
	beforeEach(() => Object.assign(H.cfg, { RAG_VISION_MODEL: "org/vision" }));

	it("is asked for with the token of the person who uploaded it", async () => {
		const bytes = await png();
		await as("ada-token", () => captionImage({ bytes, name: "a.png", declaredMime: "image/png" }));
		expect(seen.gateway.map((r) => r.headers.authorization)).toEqual(["Bearer ada-token"]);
	});

	it("is not asked for at all once their sign-in has ended", async () => {
		const bytes = await png();
		const asked = as(new SignInTokenError("sign_in_required"), () => captionImage({ bytes, name: "a.png", declaredMime: "image/png" }));
		await expect(asked).rejects.toThrow();
		expect(everythingSent()).toBe('{"gateway":[],"elsewhere":[]}');
	});
});

describe.each(senders)("with the setting off, %s", (_name, send) => {
	it.each(["", "false", " FALSE "])("(%j) the shared key goes out as the caller set it, person or not", async (value) => {
		H.cfg.MODEL_GATEWAY_USES_SIGN_IN = value;
		await as("ada-token", () => send(`${base.gateway}/v1/models`, withKey));
		await send(`${base.gateway}/v1/models`, withKey);
		expect(seen.gateway.map((r) => r.headers.authorization)).toEqual([`Bearer ${SHARED}`, `Bearer ${SHARED}`]);
	});
});

describe("the setting", () => {
	const sso = { OIDC_ISSUER: "https://sso.example.org/realms/org", OIDC_CLIENT_ID: "alpha", OIDC_CLIENT_SECRET: "fixture" };

	it("refuses a value it does not know, rather than taking it for off", () => {
		H.cfg.MODEL_GATEWAY_USES_SIGN_IN = "yes";
		expect(() => gatewayUsesSignIn()).toThrow(/must be "true" or "false"/);
		expect(() => assertGatewaySignInAtBoot()).toThrow();
	});

	it("stops the boot without an organisation sign-in to take tokens from", () => {
		expect(() => assertGatewaySignInAtBoot()).toThrow(/needs the organisation's sign-in/);
	});

	it("stops the boot when tokens would cross the internet in cleartext, and allows this stack's own network", () => {
		Object.assign(H.cfg, sso, { OPENAI_BASE_URL: "http://gateway.example.org/v1" });
		expect(() => assertGatewaySignInAtBoot()).toThrow(/cleartext/);
		for (const url of ["https://gateway.example.org/v1", "http://otari:8000/v1", "http://127.0.0.1:8000/v1"]) {
			H.cfg.OPENAI_BASE_URL = url;
			expect(() => assertGatewaySignInAtBoot()).not.toThrow();
		}
	});

	it("asks nothing of a deployment that leaves it off", () => {
		for (const key of Object.keys(H.cfg)) delete H.cfg[key];
		expect(() => assertGatewaySignInAtBoot()).not.toThrow();
	});
});
