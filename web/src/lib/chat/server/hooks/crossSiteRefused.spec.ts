// A write from another site that carries the session cookie is answered 403 by the real hook, and the route
// never runs. The same write from this site reaches the route.
import { beforeEach, describe, expect, it, vi } from "vitest";

const authenticateRequest = vi.hoisted(() => vi.fn());
vi.mock("$lib/chat/server/database", () => ({
	collections: { sessions: { updateOne: vi.fn(async () => ({ acknowledged: true })) } },
}));
vi.mock("$lib/chat/server/auth", () => ({
	authenticateRequest,
	loginEnabled: () => true,
	refreshSessionCookie: vi.fn(),
}));
vi.mock("$lib/chat/server/models", () => ({
	ensureModelsReady: vi.fn(async () => {}),
	registryCanServe: () => true,
}));
vi.mock("$lib/chat/server/config", () => ({
	config: {
		checkForUpdates: vi.fn(async () => {}),
		AUTOMATIC_LOGIN: "",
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
	authenticateRequest.mockResolvedValue({ user: undefined, sessionId: "s1", secretSessionId: "secret", isAdmin: false });
});

async function send(method: string, headers: Record<string, string>): Promise<Response> {
	const { handleRequest } = await import("$lib/chat/server/hooks/handle");
	const url = new URL("https://alpha.example.org/chat/api/v2/conversations/x");
	const request = new Request(url, { method, headers: { accept: "application/json", cookie: "session=abc", ...headers } });
	const event = {
		url,
		request,
		locals: {},
		route: { id: null },
		params: {},
		cookies: { get: () => undefined, set: vi.fn(), delete: vi.fn() },
		getClientAddress: () => "203.0.113.5",
		setHeaders: vi.fn(),
	};
	return handleRequest({ event, resolve } as never).catch((e: unknown) => e as Response);
}

describe("the hook refuses a cookie-bearing write from another site with 403", () => {
	it.each([
		["a POST with no Content-Type", "POST", { origin: "https://other.example.org" }],
		["a DELETE", "DELETE", { origin: "https://other.example.org" }],
		["a POST with Origin: null", "POST", { origin: "null", "content-type": "text/plain" }],
	])("%s", async (_name, method, headers) => {
		const res = await send(method, headers);
		expect(res.status).toBe(403);
		expect(resolve).not.toHaveBeenCalled();
	});

	it("lets the same DELETE from this site reach the route", async () => {
		const res = await send("DELETE", { origin: "https://alpha.example.org" });
		expect(res.status).toBe(200);
		expect(resolve).toHaveBeenCalledTimes(1);
	});
});
