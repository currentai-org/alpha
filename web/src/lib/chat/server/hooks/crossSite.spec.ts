import { describe, expect, it } from "vitest";
import { crossSiteRefusal } from "./crossSite";

const SITE = "https://alpha.example.org";
const req = (method: string, headers: Record<string, string>, body?: BodyInit) =>
	new Request(`${SITE}/chat/api/v2/conversations/x`, { method, headers, body });
const COOKIE = { cookie: "session=abc" };

describe("a write from another site is refused, whatever its content type", () => {
	it.each([
		["a cookie-bearing POST with no Content-Type", "POST", { ...COOKIE, origin: "https://other.example.org" }],
		["a cookie-bearing JSON POST", "POST", { ...COOKIE, origin: "https://other.example.org", "content-type": "application/json" }],
		["a cookie-bearing DELETE", "DELETE", { ...COOKIE, origin: "https://other.example.org" }],
		["a cookie-bearing PATCH from another port of the same host", "PATCH", { ...COOKIE, origin: "https://alpha.example.org:8443" }],
		["a form POST from a sandboxed frame (Origin: null)", "POST", { origin: "null", "content-type": "application/x-www-form-urlencoded" }],
		["a cookie-bearing POST with Origin: null", "POST", { ...COOKIE, origin: "null" }],
		["a form POST with no Origin", "POST", { "content-type": "multipart/form-data; boundary=x" }],
	])("%s", (_name, method, headers) => {
		expect(crossSiteRefusal(req(method, headers))).not.toBeNull();
	});
});

describe("this site's own writes and non-browser callers pass", () => {
	it.each([
		["a same-origin JSON POST with the cookie", "POST", { ...COOKIE, origin: SITE, "content-type": "application/json" }],
		["a same-origin DELETE with the cookie", "DELETE", { ...COOKIE, origin: SITE }],
		["a same-origin form POST", "POST", { origin: SITE, "content-type": "application/x-www-form-urlencoded" }],
		["a token caller from another origin, with no cookie", "POST", { origin: "https://tool.example.net", authorization: "Bearer t", "content-type": "application/json" }],
		["a cookie-bearing JSON POST with no Origin (not a browser)", "POST", { ...COOKIE, "content-type": "application/json" }],
		["a GET from another site", "GET", { ...COOKIE, origin: "https://other.example.org" }],
	])("%s", (_name, method, headers) => {
		expect(crossSiteRefusal(req(method, headers))).toBeNull();
	});

	it("takes PUBLIC_ORIGIN's host as this site too", () => {
		const r = req("POST", { ...COOKIE, origin: "https://chat.example.org" });
		expect(crossSiteRefusal(r)).not.toBeNull();
		expect(crossSiteRefusal(r, "https://chat.example.org")).toBeNull();
	});
});
