import { describe, it, expect, vi, beforeEach } from "vitest";

// This route is Better Auth's own catch-all — every sign-in/session/callback request for
// Google, GitHub, HF, passkey, and email-OTP flows through it. Sign-in has no flag of its own any more;
// the one gate left here is the organization sub-path.
const getAuthHandler = vi.fn();
vi.mock("$lib/chat/server/betterAuth", () => ({
	getAuth: () => ({ handler: getAuthHandler }),
}));
// This route's org gate. Split to workspaceOrgCreationEnabled: this route is entirely about creating an
// additional workspace / inviting members, never just seeing your own, so it stays gated on the
// org-creation flag specifically.
const workspaceOrgCreationEnabledMock = vi.fn(() => true);
vi.mock("$lib/chat/server/workspacesGate", () => ({
	workspaceOrgCreationEnabled: () => workspaceOrgCreationEnabledMock(),
}));

// An instance that has not polled PostHog reads every flag as its OFF fallback, so the route must poll
// before the org gate.
const ensureFlagsPolledMock = vi.fn(async () => {});
vi.mock("$lib/chat/server/flags", () => ({ ensureFlagsPolled: () => ensureFlagsPolledMock() }));

import { GET, POST } from "./+server";

// A real, non-organization path, so the organization-route gate stays inert for the sign-in tests.
function fakeEvent(pathname = "/chat/api/auth/callback/google") {
	const url = new URL(`https://alpha.example.org${pathname}`);
	return { url, request: new Request(url), getClientAddress: () => "192.0.2.4" } as Parameters<typeof GET>[0];
}
const event = fakeEvent();

/** Better Auth got this event's request, counted under the connection's address (visitorAddress.ts). */
function expectReached(ev: Parameters<typeof GET>[0]) {
	expect(getAuthHandler).toHaveBeenCalledTimes(1);
	const sent = getAuthHandler.mock.calls[0][0] as Request;
	expect(sent.url).toBe(ev.request.url);
	expect(sent.method).toBe(ev.request.method);
	expect(sent.headers.get("x-forwarded-for")).toBe("192.0.2.4");
}

describe("Better Auth catch-all route — sign-in reaches Better Auth with no flag in the way", () => {
	beforeEach(() => {
		getAuthHandler.mockReset();
		workspaceOrgCreationEnabledMock.mockReset().mockReturnValue(true);
	});

	it("GET reaches Better Auth's own handler", async () => {
		getAuthHandler.mockResolvedValueOnce(new Response("ok"));

		const res = await GET(event);

		expectReached(event);
		expect(await res.text()).toBe("ok");
	});

	it("POST reaches Better Auth's own handler — the request shape a real sign-in submission takes", async () => {
		getAuthHandler.mockResolvedValueOnce(new Response("ok"));

		const res = await POST(event);

		expectReached(event);
		expect(await res.text()).toBe("ok");
	});
});

describe("Better Auth catch-all route — organization sub-path gate", () => {
	beforeEach(() => {
		getAuthHandler.mockReset();
		workspaceOrgCreationEnabledMock.mockReset();
	});

	it("404s an organization route when workspaceOrgCreationEnabled() is off, without reaching Better Auth's handler", async () => {
		workspaceOrgCreationEnabledMock.mockReturnValue(false);
		const orgEvent = fakeEvent("/chat/api/auth/organization/create");

		await expect(GET(orgEvent)).rejects.toMatchObject({ status: 404 });
		expect(getAuthHandler).not.toHaveBeenCalled();
	});

	it("leaves a non-organization route (sign-in callback) untouched when workspaceOrgCreationEnabled() is off", async () => {
		workspaceOrgCreationEnabledMock.mockReturnValue(false);
		getAuthHandler.mockResolvedValueOnce(new Response("ok"));
		const signinEvent = fakeEvent("/chat/api/auth/callback/google");

		const res = await GET(signinEvent);

		expectReached(signinEvent);
		expect(await res.text()).toBe("ok");
	});

	it("reaches an organization route when workspaceOrgCreationEnabled() is on", async () => {
		workspaceOrgCreationEnabledMock.mockReturnValue(true);
		getAuthHandler.mockResolvedValueOnce(new Response("ok"));
		const orgEvent = fakeEvent("/chat/api/auth/organization/create");

		const res = await GET(orgEvent);

		expectReached(orgEvent);
		expect(await res.text()).toBe("ok");
	});
});
