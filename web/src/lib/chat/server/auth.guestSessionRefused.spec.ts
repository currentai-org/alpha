import { describe, it, expect, vi, beforeEach } from "vitest";

// With sign-in mandatory (AUTOMATIC_LOGIN="true", sign-in configured), a signed-out request outside the
// sign-in pages gets no guest session: nothing is minted, so no cookie and no spend of the address's
// guest-mint allowance. The sign-in pages and the admin panel still get one, and with the setting off
// every cookie-less request mints as before.
const cfg = vi.hoisted(() => ({ AUTOMATIC_LOGIN: "true" as string | undefined, BETTER_AUTH_SECRET: "s".repeat(64) }));
const signInConfigured = vi.hoisted(() => ({ on: true }));
const spendGuestSessionMint = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("./oidcConfig", () => ({ OIDConfig: {}, loginEnabled: () => signInConfigured.on }));
vi.mock("./db/guestSessionMintAllowance", () => ({ spendGuestSessionMint, GuestSessionMintRefused: class extends Error {} }));
vi.mock("$lib/chat/server/database", () => ({
	collections: {
		sessions: { findOne: vi.fn(async () => null) },
		users: { findOne: vi.fn(async () => null) },
		semaphores: { deleteMany: vi.fn(async () => ({ acknowledged: true, deletedCount: 0 })) },
	},
}));
vi.mock("$app/server", () => ({ getRequestEvent: () => ({ getClientAddress: () => "203.0.113.5" }) }));
vi.mock("$lib/chat/server/betterAuth", () => ({ getAuth: () => ({ api: { getSession: async () => null } }) }));

import { authenticateRequest, guestSessionRefused } from "./auth";

const noCookies = { get: () => undefined } as unknown as Parameters<typeof authenticateRequest>[1];
const at = (path: string) => new URL(`http://localhost${path}`);

describe("with sign-in mandatory, a signed-out visitor gets no guest session outside signing in", () => {
	beforeEach(() => {
		cfg.AUTOMATIC_LOGIN = "true";
		signInConfigured.on = true;
		spendGuestSessionMint.mockClear();
	});

	it("mints nothing for a cookie-less turn: no secret for a cookie, no guest-mint spent, a session id of its own", async () => {
		const a = await authenticateRequest(new Headers(), noCookies, at("/chat/conversation/abc"));
		const b = await authenticateRequest(new Headers(), noCookies, at("/chat/conversation/abc"));

		expect(a.guestRefused).toBe(true);
		expect(a.mintedSession).toBeFalsy();
		expect(a.secretSessionId).toBe("");
		expect(spendGuestSessionMint).not.toHaveBeenCalled();
		expect(a.sessionId, "two refused visitors shared one session id").not.toBe(b.sessionId);
	});

	it("still mints on the sign-in pages and the admin panel, which keep their session", async () => {
		for (const path of ["/chat/login", "/chat/api/auth/sign-in/email", "/chat/admin"]) {
			const r = await authenticateRequest(new Headers(), noCookies, at(path));
			expect(r.mintedSession, path).toBe(true);
			expect(r.guestRefused, path).toBeFalsy();
		}
	});

	it("mints as before when the setting is unset, or when no sign-in is configured", () => {
		cfg.AUTOMATIC_LOGIN = undefined;
		expect(guestSessionRefused(at("/chat/conversation/abc"))).toBe(false);
		cfg.AUTOMATIC_LOGIN = "true";
		signInConfigured.on = false;
		expect(guestSessionRefused(at("/chat/conversation/abc"))).toBe(false);
	});
});
