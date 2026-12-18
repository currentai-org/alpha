import { describe, expect, it } from "vitest";
import { cookieSecure } from "./cookieSecure";

const base = { dev: false, cookieSecure: "", allowInsecureCookies: "", publicOrigin: "" };

describe("the app's cookies are Secure whenever the install is served over https", () => {
	it("an https PUBLIC_ORIGIN makes cookies Secure even with ALLOW_INSECURE_COOKIES=true", () => {
		expect(
			cookieSecure({ ...base, allowInsecureCookies: "true", publicOrigin: "https://chat.example.org" })
		).toBe(true);
	});

	it("a plain http localhost install with ALLOW_INSECURE_COOKIES=true keeps cookies working over http", () => {
		expect(
			cookieSecure({ ...base, allowInsecureCookies: "true", publicOrigin: "http://localhost:3000" })
		).toBe(false);
	});

	it("COOKIE_SECURE=false still overrides an https origin", () => {
		expect(cookieSecure({ ...base, cookieSecure: "false", publicOrigin: "https://chat.example.org" })).toBe(
			false
		);
	});

	it("COOKIE_SECURE=true forces Secure in dev", () => {
		expect(cookieSecure({ ...base, dev: true, cookieSecure: "true" })).toBe(true);
	});

	it("with nothing set outside dev, cookies are Secure", () => {
		expect(cookieSecure(base)).toBe(true);
	});

	it("dev over http sends cookies without Secure", () => {
		expect(cookieSecure({ ...base, dev: true, publicOrigin: "http://localhost:5173" })).toBe(false);
	});
});
