// When an address is over its hourly guest-session allowance, the request that would have minted one is
// answered 429 with the wait in Retry-After, before the route runs. Anything else authenticateRequest
// throws still propagates as before.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { GuestSessionMintRefused } from "$lib/chat/server/db/guestSessionMintAllowance";

const authenticateRequest = vi.hoisted(() => vi.fn());
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));
vi.mock("$lib/chat/server/auth", () => ({
	authenticateRequest,
	loginEnabled: () => false,
	refreshSessionCookie: vi.fn(),
}));
vi.mock("$lib/chat/server/models", () => ({
	ensureModelsReady: vi.fn(async () => {}),
	registryCanServe: () => true,
}));
vi.mock("$lib/chat/server/config", () => ({
	config: {
		checkForUpdates: vi.fn(async () => {}),
		AUTOMATIC_LOGIN: "false",
		PUBLIC_ORIGIN: "https://alpha.example.org",
		PUBLIC_GOOGLE_ANALYTICS_ID: "",
	},
	ready: Promise.resolve(),
}));
vi.mock("$lib/chat/server/logger", () => ({
	logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("$app/env", () => ({ dev: false, building: false }));

const resolve = vi.fn(async () => new Response("resolved", { status: 200 }));

beforeEach(() => {
	vi.clearAllMocks();
});

async function throughHook(pathname: string, accept = "text/html"): Promise<Response> {
	const { handleRequest } = await import("$lib/chat/server/hooks/handle");
	const url = new URL(`https://alpha.example.org${pathname}`);
	const request = new Request(url, { method: "GET", headers: { accept } });
	const event = { url, request, locals: {}, route: { id: null }, params: {}, cookies: { get: () => undefined } };
	return handleRequest({ event, resolve } as never);
}

describe("the handle hook answers a refused guest-session mint with 429 and the wait", () => {
	it("returns 429 with Retry-After and does not reach the route", async () => {
		authenticateRequest.mockRejectedValue(new GuestSessionMintRefused(90));

		const res = await throughHook("/chat/api/warm", "application/json");

		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe("90");
		expect((await res.json()).error).toMatch(/Too many new sessions/);
		expect(resolve).not.toHaveBeenCalled();
	});

	it("lets a health check through, since a monitor is not a guest", async () => {
		authenticateRequest.mockRejectedValue(new GuestSessionMintRefused(90));

		const res = await throughHook("/chat/healthcheck", "*/*");

		expect(res.status).toBe(200);
		expect(authenticateRequest).not.toHaveBeenCalled();
	});

	it("still throws any other authentication failure", async () => {
		authenticateRequest.mockRejectedValue(new Error("database down"));

		await expect(throughHook("/chat/")).rejects.toThrow("database down");
	});
});
