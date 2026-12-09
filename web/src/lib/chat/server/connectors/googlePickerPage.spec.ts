import { describe, expect, it } from "vitest";
import { googlePickerPage, pickerPageCsp } from "./googlePickerPage";

const input = {
	appId: "123456789012",
	apiKey: "picker-key",
	clientId: "123456789012-abc.apps.googleusercontent.com",
	loginHint: "me@example.org",
	returnTo: "/chat/settings/connectors",
};

const directives = (csp: string) => new Map(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));

describe("the Choose Drive files page", () => {
	it("hands the page the app id, the API key, the client and the account, and no token of the server's", async () => {
		const res = googlePickerPage(input, "n0nce");
		const html = await res.text();
		const config = JSON.parse(/<script type="application\/json" id="picker-config">(.*?)<\/script>/.exec(html)?.[1] ?? "null");
		expect(config).toEqual(input);
		expect(html).toContain('<script nonce="n0nce" src="https://apis.google.com/js/api.js"');
		// The Picker's token is asked of Google in the browser, for drive.file alone.
		expect(html).toContain('scope: "https://www.googleapis.com/auth/drive.file"');
		expect(html).not.toContain("gmail");
	});

	it("is never cached and leaks no referrer", () => {
		const res = googlePickerPage(input, "n0nce");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
	});

	it("allows Google's loader and the Picker frame on this page only, by nonce, and refuses being framed", () => {
		const csp = directives(googlePickerPage(input, "n0nce").headers.get("content-security-policy") ?? "");
		expect(csp.get("script-src")).toEqual(["'nonce-n0nce'", "'strict-dynamic'", "https://apis.google.com", "https://accounts.google.com"]);
		expect(csp.get("frame-src")).toContain("https://docs.google.com");
		expect(csp.get("default-src")).toEqual(["'none'"]);
		expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
		expect(pickerPageCsp("x")).not.toContain("'unsafe-eval'");
	});

	it("keeps an account name holding </script> inside its JSON block", async () => {
		const html = await googlePickerPage({ ...input, loginHint: "</script><script>alert(1)</script>" }, "n0nce").text();
		expect(html.match(/<script/g)?.length).toBe(4);
		const config = JSON.parse(/id="picker-config">(.*?)<\/script>/.exec(html)?.[1] ?? "null");
		expect(config.loginHint).toBe("</script><script>alert(1)</script>");
	});
});
