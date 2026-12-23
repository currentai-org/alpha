import { describe, expect, it } from "vitest";
import { sandboxPage, sandboxUrl } from "./sandboxPage";

const origins = { sandbox: "https://apps.example.org", app: "https://alpha.example.org" };
const request = (url: string, host = "apps.example.org") => new Request(url, { headers: { host } });

describe("the MCP Apps sandbox page", () => {
	it("is served on the sandbox host, under the app's own policy", async () => {
		const res = sandboxPage(request(sandboxUrl(origins.sandbox, { connectDomains: ["https://api.example.com"] })), origins);
		expect(res?.status).toBe(200);
		expect(res?.headers.get("content-security-policy")).toContain("connect-src https://api.example.com;");
		expect(res?.headers.get("content-security-policy")).toContain("frame-ancestors https://alpha.example.org");
		expect(res?.headers.get("set-cookie")).toBeNull();
	});
	it("does not exist on Alpha's own host, where app code would sit beside the session", () => {
		expect(sandboxPage(request(sandboxUrl(origins.sandbox, {}), "alpha.example.org"), origins)).toBeNull();
	});
	it("tells this computer's two names apart on one port, so an installation with no second hostname has one", () => {
		const local = { sandbox: "http://localhost:4100", app: "http://127.0.0.1:4100" };
		const url = sandboxUrl(local.sandbox, {});
		expect(sandboxPage(request(url, "localhost:4100"), local)?.headers.get("content-security-policy")).toContain(`frame-ancestors ${local.app}`);
		expect(sandboxPage(request(url, "127.0.0.1:4100"), local)).toBeNull();
	});
	it("does not exist until both origins are set", () => {
		expect(sandboxPage(request(sandboxUrl(origins.sandbox, {})), { ...origins, sandbox: null })).toBeNull();
		expect(sandboxPage(request(sandboxUrl(origins.sandbox, {})), { ...origins, app: null })).toBeNull();
	});
	it("cleans the policy in the address again, so a hand-made link cannot loosen it", () => {
		const url = `${origins.sandbox}/chat/api/mcp-apps/sandbox?csp=${encodeURIComponent('{"connectDomains":["*","https://a.example.com; script-src *"]}')}`;
		expect(sandboxPage(request(url), origins)?.headers.get("content-security-policy")).toContain("connect-src 'none'");
	});
});
