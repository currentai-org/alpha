// With sign-in mandatory (AUTOMATIC_LOGIN="true"), a visitor refused a guest session
// (auth.ts, guestSessionRefused) is sent to sign-in, a page load and a turn alike (the first sign-in gate
// redirects every method, ahead of the 401 one), the route never runs, and no response sets a session
// cookie for them.
import { describe, expect, it, vi, beforeEach } from "vitest";

const authenticateRequest = vi.hoisted(() => vi.fn());
const refreshSessionCookie = vi.hoisted(() => vi.fn());
vi.mock("$lib/chat/server/database", () => ({
	collections: { sessions: { updateOne: vi.fn(async () => ({ acknowledged: true })) } },
}));
vi.mock("$lib/chat/server/auth", () => ({
	authenticateRequest,
	loginEnabled: () => true,
	refreshSessionCookie,
}));
vi.mock("$lib/chat/server/models", () => ({
	ensureModelsReady: vi.fn(async () => {}),
	registryCanServe: () => true,
}));
vi.mock("$lib/chat/server/config", () => ({
	config: {
		checkForUpdates: vi.fn(async () => {}),
		AUTOMATIC_LOGIN: "true",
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
const refused = { user: undefined, sessionId: "a-fresh-id", secretSessionId: "", isAdmin: false, guestRefused: true };

beforeEach(() => {
	vi.clearAllMocks();
	authenticateRequest.mockResolvedValue(refused);
});

async function throughHook(pathname: string, method: "GET" | "POST", accept: string): Promise<Response> {
	const { handleRequest } = await import("$lib/chat/server/hooks/handle");
	const url = new URL(`https://alpha.example.org${pathname}`);
	const headers: Record<string, string> = { accept, origin: "https://alpha.example.org" };
	const request = new Request(url, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
	const event = {
		url,
		request,
		locals: {},
		route: { id: null },
		params: {},
		cookies: { get: () => undefined, set: vi.fn(), delete: vi.fn() },
		getClientAddress: () => "203.0.113.5",
	};
	return handleRequest({ event, resolve } as never);
}

describe("with sign-in mandatory, a visitor refused a guest session gets no cookie", () => {
	it("sends a signed-out turn to sign-in without running it, and sets no session cookie", async () => {
		const res = await throughHook("/chat/conversation", "POST", "application/json").catch((e: unknown) => e as Response);

		expect([302, 303, 307]).toContain((res as { status: number }).status);
		expect(refreshSessionCookie).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
	});

	it("sends a signed-out page load to sign-in and sets no session cookie", async () => {
		const res = await throughHook("/chat/", "GET", "text/html").catch((e: unknown) => e as Response);

		expect([302, 303, 307]).toContain((res as { status: number }).status);
		expect(refreshSessionCookie).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
	});

	it.each([["/r/AAAAAAAAAAAAAAAAAAAAAAAA"], ["/s/0b7e8c1a-1111-4222-8333-444455556666"]])(
		"sends a signed-out visitor on a shared chat's link %s to sign-in and back to the chat afterwards",
		async (path) => {
			const res = await throughHook(`/chat${path}`, "GET", "text/html").catch((e: unknown) => e as Response);

			const to = new URL((res as Response).headers.get("location")!, "https://alpha.example.org");
			expect(to.pathname).toMatch(/\/login$/);
			expect(to.searchParams.get("next")).toBe(`/chat${path}`);
			expect(resolve).not.toHaveBeenCalled();
		}
	);

	it("answers update.sh's version check without a session instead of sending it to sign-in", async () => {
		const res = await throughHook("/chat/api/version", "GET", "*/*").catch((e: unknown) => e as Response);

		expect((res as { status: number }).status).toBe(200);
		expect(resolve).toHaveBeenCalledOnce();
	});
});
