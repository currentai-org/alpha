import { describe, expect, it } from "vitest";
import { appCspHeader, cleanCsp, withFrameSource } from "./csp";

const APP = "https://alpha.example.org";
const directive = (policy: string, name: string) =>
	policy.split("; ").find((d) => d.startsWith(`${name} `))?.slice(name.length + 1);

describe("appCspHeader", () => {
	it("lets an app that declares nothing reach nothing", () => {
		const policy = appCspHeader(undefined, APP);
		expect(directive(policy, "default-src")).toBe("'none'");
		expect(directive(policy, "connect-src")).toBe("'none'");
		expect(directive(policy, "frame-src")).toBe("'none'");
		expect(directive(policy, "form-action")).toBe("'none'");
		expect(directive(policy, "script-src")).toBe("'unsafe-inline'");
	});
	it("opens each kind of source only to the domains declared for it", () => {
		const policy = appCspHeader({ connectDomains: ["https://api.example.com", "wss://live.example.com"], resourceDomains: ["https://*.cdn.example.com"] }, APP);
		expect(directive(policy, "connect-src")).toBe("https://api.example.com wss://live.example.com");
		expect(directive(policy, "script-src")).toBe("'unsafe-inline' https://*.cdn.example.com");
		expect(directive(policy, "frame-src")).toBe("'none'");
	});
	it.each(["*", "https:", "https://*", "data:", "'unsafe-eval'", "http://plain.example.com", "https://a.example.com; script-src *", "https://a.example.com https://b.example.com", "https://a.example.com/path", 4, null])(
		"drops %j, which is not one secure origin",
		(bad) => {
			expect(cleanCsp({ connectDomains: [bad], resourceDomains: [bad], frameDomains: [bad], baseUriDomains: [bad] })).toEqual({});
		}
	);
	it("lets only Alpha's own page frame the proxy", () => {
		expect(directive(appCspHeader({}, APP), "frame-ancestors")).toBe(APP);
	});
});

describe("withFrameSource", () => {
	it("adds the origin to the page's frame-src once and leaves the rest alone", () => {
		const policy = "default-src 'self'; frame-src 'self' https://tally.so; img-src data:";
		const once = withFrameSource(policy, "https://apps.example.org");
		expect(once).toBe("default-src 'self'; frame-src 'self' https://tally.so https://apps.example.org; img-src data:");
		expect(withFrameSource(once, "https://apps.example.org")).toBe(once);
	});
});
