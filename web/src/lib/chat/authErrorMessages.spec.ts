import { describe, expect, it } from "vitest";
import { friendlyAuthErrorMessage, friendlyOrgSignInError, friendlyPasskeyError } from "./authErrorMessages";

describe("friendlyAuthErrorMessage", () => {
	it("explains a state_mismatch as an expired link, not a raw code", () => {
		const message = friendlyAuthErrorMessage("state_mismatch");
		expect(message).not.toContain("state_mismatch");
		expect(message.toLowerCase()).toContain("expired");
	});

	it("reads a cancelled consent (access_denied) as a cancellation, naming neither linking nor the raw code", () => {
		const message = friendlyAuthErrorMessage("access_denied");
		expect(message).not.toContain("access_denied");
		expect(message.toLowerCase()).not.toContain("link");
		expect(message.toLowerCase()).toContain("cancelled");
	});

	it("tells a person whose provider hasn't verified their address that no account was made and what to do", () => {
		const message = friendlyAuthErrorMessage("sign_up_email_not_verified");
		expect(message).not.toContain("sign_up_email_not_verified");
		expect(message).toContain("no account was made");
		expect(message.toLowerCase()).toContain("verify");
	});

	it("still names an unlisted code rather than dropping it silently", () => {
		expect(friendlyAuthErrorMessage("some_new_code")).toBe(
			"Linking failed (some_new_code). Try again in a moment."
		);
	});
});

describe("friendlyPasskeyError", () => {
	it("tells a visitor whose passkey ceremony failed to sign in another way, naming each offered method, never the bare 'Auth cancelled'", () => {
		for (const code of ["AUTH_CANCELLED", "ERROR_CEREMONY_ABORTED", "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY"]) {
			const message = friendlyPasskeyError({ code, message: "Auth cancelled" }, ["Google", "GitHub", "Hugging Face"]);
			expect(message).not.toMatch(/auth cancelled/i);
			expect(message).toBe(
				"No passkey was used. If this device doesn't have one for Alpha, sign in with email, Google, GitHub or Hugging Face below."
			);
		}
	});

	it("names only email when the deployment offers no other provider", () => {
		expect(friendlyPasskeyError({ code: "AUTH_CANCELLED" }, [])).toMatch(/sign in with email below\.$/);
	});

	it("keeps the server's own message for an options-request failure, which is not a ceremony failure", () => {
		expect(friendlyPasskeyError({ code: "TOO_MANY_REQUESTS", message: "Too many requests" }, ["Google"])).toBe(
			"Too many requests"
		);
	});
});

describe("friendlyOrgSignInError", () => {
	it("names the organisation's login and says to check its settings when its provider is not found, never Better Auth's bare text", () => {
		const message = friendlyOrgSignInError({ code: "PROVIDER_NOT_FOUND", message: "Provider not found" }, "Example Org");
		expect(message).toContain("Example Org");
		expect(message).toContain("OIDC_ISSUER");
		expect(message).not.toBe("Provider not found");
	});

	it("keeps the server's own message for any other failure", () => {
		expect(friendlyOrgSignInError({ code: "SOMETHING_ELSE", message: "Too many requests" }, "Example Org")).toBe("Too many requests");
	});
});
