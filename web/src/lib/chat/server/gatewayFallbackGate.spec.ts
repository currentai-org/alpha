import { beforeEach, describe, expect, it, vi } from "vitest";

const edition = vi.hoisted(() => ({ selfHost: false }));
vi.mock("$lib/chat/server/edition", () => ({ selfHostEdition: () => edition.selfHost }));
beforeEach(() => {
	edition.selfHost = false;
});

import {
	crossModelRouterURL,
	gatewayEndUser,
	gatewayEndUserHeader,
	gatewayUserId,
	gatewayFallbackOverride,
	gatewayNoCache,
	gatewayRetryDelayMs,
} from "./gatewayFallbackGate";

// What decides whether works is what goes ON THE WIRE and how long the turn waits before
// giving up, so these assert the body fragment and the millisecond figure rather than a boolean.
// The two that matter are the side-call exclusion and the cap: each one, removed, turns exactly its
// own test red and nothing else.

/** The exact 429 body the production gateway returns, trimmed to what we parse. */
const REAL_429_BODY =
	'{"error":{"message":"No deployments available for selected model, Try again in 5 seconds. ' +
	"Passed model=swiss-ai/apertus-v1.5-70b. pre-call-checks=False, cooldown_list=['0218788']\"}}";

describe("gatewayFallbackOverride — which calls are allowed to make the gateway refuse", () => {
	it("asks the gateway not to substitute on the turn the user reads", () => {
		expect(gatewayFallbackOverride(true)).toEqual({ disable_fallbacks: true });
	});

	it("sends nothing on a side call, so a classifier keeps landing wherever the gateway has room", () => {
		expect(gatewayFallbackOverride(false)).toEqual({});
		expect(gatewayFallbackOverride(undefined)).toEqual({});
	});

	// A host that validates its body strictly answers 422 extra_forbidden on this field.
	const GATEWAY = "https://gateway.example/v1";
	it("sends nothing to a host that is not the gateway, which would reject the unknown field", () => {
		expect(gatewayFallbackOverride(true, "https://api.mistral.ai/v1", GATEWAY)).toEqual({});
		// A self-host may name Mistral's EU address as its own model server: one URL, unknown to the app.
		expect(gatewayFallbackOverride(true, "https://api.eu.mistral.ai/v1", "https://api.eu.mistral.ai/v1")).toEqual({});
		// A name that only contains Mistral's is somebody else's host.
		expect(gatewayFallbackOverride(true, "https://api.mistral.ai.example.com/v1", "https://api.mistral.ai.example.com/v1")).toEqual({
			disable_fallbacks: true,
		});
	});

	it("still asks the gateway itself, trailing slash or not", () => {
		expect(gatewayFallbackOverride(true, `${GATEWAY}/`, GATEWAY)).toEqual({ disable_fallbacks: true });
	});

	// An event deployment's primary can be an adapter in front of the gateway while the backup lane calls
	// the gateway directly.
	const ADAPTER = "https://mozfest.example/folkways-adapter/v1";
	it("asks the gateway not to substitute on the backup lane too, when the primary is a relay in front of it", () => {
		expect(gatewayFallbackOverride(true, GATEWAY, [ADAPTER, GATEWAY])).toEqual({ disable_fallbacks: true });
		expect(gatewayFallbackOverride(true, ADAPTER, [ADAPTER, GATEWAY])).toEqual({ disable_fallbacks: true });
		expect(gatewayFallbackOverride(true, "https://api.mistral.ai/v1", [ADAPTER, GATEWAY])).toEqual({});
	});

	it("ignores an unset backup URL in the list rather than treating every host as the gateway", () => {
		expect(gatewayFallbackOverride(true, "https://api.mistral.ai/v1", [GATEWAY, undefined, ""])).toEqual({});
	});
	// setup.sh writes OPENAI_BASE_URL=https://api.mistral.ai/v1 for a self-host with a Mistral key, so
	// the URL in the gateway's slot is La Plateforme itself, which rejects the field with a 422.
	it("sends nothing to La Plateforme when a self-host names it as OPENAI_BASE_URL", () => {
		const MISTRAL = "https://api.mistral.ai/v1";
		expect(gatewayFallbackOverride(true, MISTRAL, [MISTRAL, undefined])).toEqual({});
		expect(gatewayFallbackOverride(true, `${MISTRAL}/`, MISTRAL)).toEqual({});
		expect(gatewayFallbackOverride(true, undefined, [MISTRAL, undefined])).toEqual({});
	});
});

describe("a self-host's own model server gets no LiteLLM fields", () => {
	beforeEach(() => {
		edition.selfHost = true;
	});

	it.each(["https://api.eu.mistral.ai/v1", "https://llm.example.org/v1", "http://127.0.0.1:8000/v1"])("sends %s nothing it could refuse", (url) => {
		expect(gatewayFallbackOverride(true, url, [url, undefined])).toEqual({});
		expect(gatewayFallbackOverride(true, undefined, [url, undefined])).toEqual({});
		expect(gatewayNoCache(true, url, [url])).toEqual({});
	});

	it("sends nothing when no server is known", () => {
		expect(gatewayFallbackOverride(true)).toEqual({});
	});
});

describe("gatewayRetryDelayMs — how long we honour a cooldown before failing honestly", () => {
	it("reads the interval out of the real gateway 429's body prose", () => {
		expect(gatewayRetryDelayMs(null, REAL_429_BODY)).toBe(5_000);
	});

	it("prefers the Retry-After header when the gateway sends a standard one", () => {
		expect(gatewayRetryDelayMs("2", REAL_429_BODY)).toBe(2_000);
	});

	it("caps a cooldown longer than the turn's own budget instead of obeying it", () => {
		// The turn dies at the 45s watchdog and preview's screening phase at 25s, so a 60s wait hands
		// the person the same nothing, later. Capped, the retry still happens and still fails fast.
		expect(gatewayRetryDelayMs("60", undefined)).toBe(6_000);
		expect(gatewayRetryDelayMs(null, "Try again in 45 seconds.")).toBe(6_000);
	});

	it("returns null when nothing named an interval, so an unrecognised 429 fails rather than retrying blind", () => {
		expect(gatewayRetryDelayMs(null, undefined)).toBeNull();
		expect(gatewayRetryDelayMs(null, "Rate limit exceeded.")).toBeNull();
		// An HTTP-date Retry-After is legal and we do not parse it; failing closed beats guessing.
		expect(gatewayRetryDelayMs("Wed, 21 Sep 2026 10:30:00 GMT", undefined)).toBeNull();
	});

	it("accepts a fractional interval, since the cap is the only thing that should shorten a wait", () => {
		expect(gatewayRetryDelayMs(null, "Try again in 0.5 seconds")).toBe(500);
	});
});

describe("crossModelRouterURL — Large 4 is answered by Large 4 or not at all", () => {
	const ROUTER = "https://router.stg.example.test/v1";
	const GATEWAYS = (wire: string) => ["https://gateway.example/v1", undefined, crossModelRouterURL(wire, ROUTER)];

	it("refuses the router's Bedrock Large 3 backup on a Large 4 answer", () => {
		expect(gatewayFallbackOverride(true, ROUTER, GATEWAYS("mistralai/mistral-large-2610"))).toEqual({
			disable_fallbacks: true,
		});
	});

	it("leaves Large 3 its same-model Bedrock backup", () => {
		expect(gatewayFallbackOverride(true, ROUTER, GATEWAYS("mistralai/mistral-large-2512"))).toEqual({});
	});

	it("still sends nothing to La Plateforme for Large 4, which rejects the field", () => {
		expect(
			gatewayFallbackOverride(true, "https://api.mistral.ai/v1", GATEWAYS("mistralai/mistral-large-2610"))
		).toEqual({});
	});
});

describe("gatewayNoCache", () => {
	const GW = "https://gateway.example.test/v1";
	it("returns LiteLLM's cache opt-out for a gateway base URL, trailing slash or not", () => {
		expect(gatewayNoCache(true, `${GW}/`, [undefined, GW])).toEqual({ cache: { "no-cache": true } });
	});
	it("returns nothing when the caller did not ask", () => {
		expect(gatewayNoCache(undefined, GW, [GW])).toEqual({});
	});
	it("returns nothing for a host that is not the gateway, or when no gateway is known", () => {
		expect(gatewayNoCache(true, "https://api.mistral.ai/v1", [GW])).toEqual({});
		expect(gatewayNoCache(true, GW, [undefined, ""])).toEqual({});
		expect(gatewayNoCache(true, "https://api.mistral.ai/v1", ["https://api.mistral.ai/v1"])).toEqual({});
	});
});

describe("gatewayEndUser — the `user` a self-hoster's gateway counts each guest by", () => {
	const gw = "http://otari:8000/v1";
	it("sends a guest's session id to the operator's own gateway when turned on", () => {
		expect(gatewayEndUser("true", `${gw}/`, gw, { sessionId: "s-hash" })).toEqual({ user: "s-hash" });
	});
	it("sends the account id, not the session, for a signed-in person", () => {
		expect(gatewayEndUser("true", gw, gw, { userId: "u1", sessionId: "s-hash" })).toEqual({ user: "u1" });
	});
	it("sends nothing unless the operator turned it on", () => {
		expect(gatewayEndUser(undefined, gw, gw, { sessionId: "s-hash" })).toEqual({});
	});
	it("sends nothing to a host that is not OPENAI_BASE_URL, such as a person's own endpoint", () => {
		expect(gatewayEndUser("true", "http://192.168.1.5:8080/v1", gw, { sessionId: "s-hash" })).toEqual({});
	});
});

describe("gatewayUserId — the id the gateway already knows a person by", () => {
	const gw = "http://otari:4000/v1";
	it("sends an account imported from Open WebUI under its Open WebUI user id, so a gateway that counted them there keeps their budget", () => {
		const imported = { _id: { toString: () => "doc-id" }, openWebUiUserId: "owui-user-7" };
		expect(gatewayEndUserHeader("X-OpenWebUI-User-Id", "true", gw, gw, { userId: gatewayUserId(imported), sessionId: "s" })).toEqual({
			"X-OpenWebUI-User-Id": "owui-user-7",
		});
		expect(gatewayEndUser("true", gw, gw, { userId: gatewayUserId(imported) })).toEqual({ user: "owui-user-7" });
	});
	it("sends any other account under its doc-store id, and a guest under nothing of an account's", () => {
		expect(gatewayUserId({ _id: { toString: () => "doc-id" } })).toBe("doc-id");
		expect(gatewayUserId(undefined)).toBeUndefined();
	});
});
