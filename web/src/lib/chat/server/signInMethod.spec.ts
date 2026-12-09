import { describe, it, expect } from "vitest";
import { signInMethod } from "./signInMethod";

describe("signInMethod names how a session was made from the auth route", () => {
	it.each([
		["/api/auth/callback/google", "google"],
		["/api/auth/callback/github", "github"],
		["/chat/api/auth/oauth2/callback/huggingface", "huggingface"],
		["/api/auth/passkey/verify-authentication", "passkey"],
		["/api/auth/sign-in/email-otp", "email-otp"],
		["/api/auth/sign-in/email", "password"],
		["/api/auth/sign-up/email", "sign-up"],
		["/api/auth/admin/impersonate-user", "other"],
	])("%s is %s", (path, via) => {
		expect(signInMethod(path)).toBe(via);
	});
});
