// Who may talk to the server. It listens on 127.0.0.1, which every program and every web page on this
// computer can reach, so being local proves nothing. The app's window opens `/__desktop/enter` with a
// one-time code the shell handed this process, and gets a cookie; any request without that cookie is
// refused before Alpha sees it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const ENTER_PATH = "/__desktop/enter";
/** The page a plugin's UI is framed in (web/src/lib/chat/server/mcp/apps/). */
const SANDBOX_PATH = "/chat/api/mcp-apps/sandbox";
const COOKIE = "alpha-desktop";

const same = (a, b) => {
	const digest = (v) => createHash("sha256").update(v).digest();
	return timingSafeEqual(digest(a), digest(b));
};

function cookieValues(header) {
	return (header ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.startsWith(`${COOKIE}=`))
		.map((part) => part.slice(COOKIE.length + 1));
}

/**
 * @param {{ host: string; sandboxHost?: string; enterCode: string }} options `host` is the app's own Host header.
 * `sandboxHost` is this server's other name, a different origin to a browser, and has one page: the empty frame a
 * plugin's UI runs in. The window's cookie belongs to `host` and is not sent there, so that page is open to
 * anyone; it holds nothing of the person's. Left out, only `host` is answered.
 */
export function createGate({ host, sandboxHost, enterCode }) {
	const session = randomBytes(32).toString("base64url");
	const origin = `http://${host}`;
	let code = enterCode;

	const refuse = (res, status) => {
		res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
		res.end("Open Alpha from its own window.\n");
	};

	/** True when the request is the app's own and should be served; otherwise it has been answered. */
	return (req, res) => {
		// A page elsewhere can point its own domain name at 127.0.0.1 and then count as same-origin with this
		// server. Its requests still carry that name here.
		const onSandbox = sandboxHost !== undefined && req.headers.host === sandboxHost;
		if (req.headers.host !== host && !onSandbox) return (refuse(res, 421), false);

		if (onSandbox) {
			// The path exactly as sent: no cookie is asked for here, so nothing that only parses to it may pass.
			if (req.method === "GET" && req.url?.split("?")[0] === SANDBOX_PATH) return true;
			return (refuse(res, 421), false);
		}

		const url = new URL(req.url ?? "/", origin);
		if (url.pathname === ENTER_PATH) {
			const given = url.searchParams.get("code") ?? "";
			if (req.method !== "GET" || !code || !same(given, code)) return (refuse(res, 403), false);
			code = null;
			// A page that moves on by itself rather than a redirect: the window came here from another origin, and
			// a SameSite=Strict cookie is not sent along a redirect that started on one.
			res.writeHead(200, {
				"set-cookie": `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict`,
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"content-security-policy": "default-src 'none'",
			});
			res.end('<!doctype html><meta http-equiv="refresh" content="0;url=/"><title>Alpha</title>');
			return false;
		}

		if (!cookieValues(req.headers.cookie).some((value) => same(value, session))) return (refuse(res, 403), false);
		// The sandboxed frames that run code a model wrote send `Origin: null`. Nothing here is for them.
		const from = req.headers.origin;
		if (from !== undefined && from !== origin) return (refuse(res, 403), false);
		return true;
	};
}
