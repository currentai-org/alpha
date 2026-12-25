import { describe, expect, it } from "vitest";
import { refuseUnverifiedSignUp, SIGN_UP_EMAIL_NOT_VERIFIED } from "./unverifiedSignUp";

const oauth = (action: string, emailVerified?: boolean) => ({
	user: { email: "someone@example.org", emailVerified },
	source: { action, method: "oauth", oauth: { providerId: "hugging-face" } },
});

describe("a provider sign-up makes an account only for a verified address", () => {
	it("refuses a first provider sign-in whose address is unverified or unstated", () => {
		expect(refuseUnverifiedSignUp(oauth("create-user", false))?.error).toBe(SIGN_UP_EMAIL_NOT_VERIFIED);
		expect(refuseUnverifiedSignUp(oauth("create-user"))?.error).toBe(SIGN_UP_EMAIL_NOT_VERIFIED);
	});

	it("lets a first provider sign-in with a verified address through", () => {
		expect(refuseUnverifiedSignUp(oauth("create-user", true))).toBeUndefined();
	});

	it("leaves returning sign-ins, links and accounts made any other way alone", () => {
		expect(refuseUnverifiedSignUp(oauth("sign-in", false))).toBeUndefined();
		expect(refuseUnverifiedSignUp(oauth("link-account", false))).toBeUndefined();
		expect(
			refuseUnverifiedSignUp({ user: { emailVerified: false }, source: { action: "create-user", method: "email" } })
		).toBeUndefined();
	});
});
