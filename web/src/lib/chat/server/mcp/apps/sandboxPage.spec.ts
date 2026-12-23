import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { APP_BLOCKED } from "$lib/chat/mcpApps/payload";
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

describe("the sandbox page's script", () => {
	/** Runs the page's script against stand-ins for the browser, as the chat page and as the app inside it. */
	async function run() {
		const html = (await sandboxPage(request(sandboxUrl(origins.sandbox, {})), origins)?.text()) as string;
		const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
		const toHost: { method?: string }[] = [];
		const frame = { setAttribute() {}, srcdoc: "", contentWindow: { postMessage() {} } };
		const parent = { postMessage: (m: { method?: string }) => toHost.push(m) };
		let hear: (e: object) => void = () => {};
		const document = { createElement: () => frame, body: { append() {} }, documentElement: { style: {} } };
		runInNewContext(script, { document, parent, addEventListener: (_: string, f: typeof hear) => (hear = f) });
		return {
			frame,
			toHost,
			give: (app: string) => hear({ source: parent, origin: origins.app, data: { method: "ui/notifications/sandbox-resource-ready", params: { html: app } } }),
			says: (method: string) => hear({ source: frame.contentWindow, origin: "null", data: { jsonrpc: "2.0", method, params: {} } }),
		};
	}

	it("hands the app its own page whole, still opening with its doctype so it is drawn the same", async () => {
		const preface = "<!-- a licence -->\n<!DOCTYPE html>";
		const rest = '<html lang="en"><head></head><body>hi</body></html>';
		const { frame, give } = await run();
		give(preface + rest);
		expect(frame.srcdoc.startsWith(`${preface}<script>`)).toBe(true);
		expect(frame.srcdoc.endsWith(`</script>${rest}`)).toBe(true);
	});

	it("takes a page of many comments and no doctype in its stride", async () => {
		const { frame, give } = await run();
		const started = Date.now();
		give("<!-- x -->".repeat(5000) + "<p>hi</p>");
		expect(frame.srcdoc.endsWith("<p>hi</p>")).toBe(true);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("passes on the word that code was blocked, and no other message kept for the sandbox itself", async () => {
		const { toHost, give, says } = await run();
		give("<p>hi</p>");
		toHost.length = 0;
		says(APP_BLOCKED);
		says("ui/notifications/sandbox-proxy-ready");
		says("ui/notifications/initialized");
		expect(toHost.map((m) => m.method)).toEqual([APP_BLOCKED, "ui/notifications/initialized"]);
	});
});
