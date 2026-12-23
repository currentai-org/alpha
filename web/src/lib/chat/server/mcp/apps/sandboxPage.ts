// The MCP Apps sandbox proxy: the page between Alpha and an app's UI, served from MCP_APPS_SANDBOX_ORIGIN.
//
// It holds no Alpha code or data. It takes the app's HTML from the chat page once, runs it in a frame of its
// own, and passes messages between the two. The app's frame has `allow-scripts` and nothing else, so its
// origin is opaque: it cannot read this page, navigate it to a looser policy, or open a window or a form.
// The spec asks for that frame's own origin only of the proxy, which is why the page below keeps both.
import { appCspHeader } from "./csp";
import { SANDBOX_PATH } from "./config";
import { APP_BLOCKED } from "$lib/chat/mcpApps/payload";

// First in the app's page: tells the proxy, once, that the browser refused to run code the app made as it ran
// (eval, WebAssembly, a worker), which only the page it happened in can see. It leaves nothing behind in the page.
const WATCH = `<script>document.currentScript.remove();document.addEventListener("securitypolicyviolation",function f(e){if(!/^(wasm-)?eval$/.test(e.blockedURI)&&e.effectiveDirective!=="worker-src")return;document.removeEventListener("securitypolicyviolation",f);parent.postMessage({jsonrpc:"2.0",method:"${APP_BLOCKED}",params:{}},"*")})</script>`;
/** What may stand before the first element: put ahead of it, the watcher would turn the page to quirks mode. */
const PREFACE = /^(?:\s|<[!]--(?:(?!-->)[^])*-->)*<!doctype[^>]*>/i;

/** A string as a script may hold it: no closing tag in it. */
const inScript = (text: string) => JSON.stringify(text).replaceAll("<", "\\u003c");

const PROXY_SCRIPT = (host: string) => `
const HOST = ${JSON.stringify(host)};
const WATCH = ${inScript(WATCH)};
const app = document.createElement("iframe");
app.setAttribute("sandbox", "allow-scripts");
app.title = "App";
let loaded = false;
addEventListener("message", (e) => {
	const method = e.data && typeof e.data === "object" ? e.data.method : undefined;
	const reserved = typeof method === "string" && method.startsWith("ui/notifications/sandbox-");
	if (e.source === parent && e.origin === HOST) {
		// Match the chat's light or dark mode: a frame whose mode differs from its page's is painted solid.
		const theme = (e.data.result?.hostContext ?? e.data.params)?.theme;
		if (theme === "light" || theme === "dark") document.documentElement.style.colorScheme = theme;
		if (method === "ui/notifications/sandbox-resource-ready") {
			if (loaded || typeof e.data.params?.html !== "string") return;
			loaded = true;
			const { html } = e.data.params;
			const at = ${PREFACE}.exec(html)?.[0].length ?? 0;
			app.srcdoc = html.slice(0, at) + WATCH + html.slice(at);
			document.body.append(app);
		} else if (!reserved && loaded) app.contentWindow.postMessage(e.data, "*");
	} else if (loaded && e.source === app.contentWindow && (!reserved || method === "${APP_BLOCKED}")) parent.postMessage(e.data, HOST);
});
parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, HOST);
`;

const page = (host: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>App</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style>
</head><body><script>${PROXY_SCRIPT(host)}</script></body></html>`;

/** The proxy's address for an app with these declared domains. */
export function sandboxUrl(sandboxOrigin: string, csp: object): string {
	const url = new URL(SANDBOX_PATH, sandboxOrigin);
	if (Object.keys(csp).length) url.searchParams.set("csp", JSON.stringify(csp));
	return url.href;
}

/**
 * The proxy page, or null when this request did not come in on the sandbox origin's host. Served from
 * Alpha's own address it would run app code beside the session, so there it does not exist. The Host header is
 * read rather than the URL, which adapter-node rewrites to ORIGIN.
 */
export function sandboxPage(
	request: Pick<Request, "url" | "headers">,
	origins: { sandbox: string | null; app: string | null }
): Response | null {
	if (!origins.sandbox || !origins.app) return null;
	if (request.headers.get("host")?.toLowerCase() !== new URL(origins.sandbox).host) return null;
	let csp: unknown;
	try {
		csp = JSON.parse(new URL(request.url).searchParams.get("csp") ?? "{}");
	} catch {
		return null;
	}
	return new Response(page(origins.app), {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": appCspHeader(csp, origins.app),
			"permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-write=(), clipboard-read=()",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
			"cache-control": "no-store",
		},
	});
}
