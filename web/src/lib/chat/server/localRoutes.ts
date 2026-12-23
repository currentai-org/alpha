// What the desktop app (localRuntime.ts) answers before any route runs: the pages of a shared install that
// it does not have, and the way to its model page until a model has been chosen.
import { base } from "$lib/chat/paths";
import { CHAT_ROUTE_ROOT } from "$lib/surface";
import type { LocalRuntime } from "$lib/chat/server/localRuntime";

/** Where a model is chosen: the first page a new desktop install shows, and a settings entry after that. */
const SETUP = `${CHAT_ROUTE_ROOT}/setup`;

/** Accounts, workspaces and administration. Better Auth's endpoints are here so nothing can make an
 *  account beside the owner. So are contributions, which nobody but the person would ever receive. */
const ABSENT = [
	"/login",
	"/logout",
	"/api/auth",
	"/admin",
	"/workspace",
	"/settings/account",
	"/settings/workspace",
	"/settings/contribute",
	"/api/contribute",
];

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** The answer for this request, or null to serve it as usual. */
export function localRouteAnswer(
	runtime: Pick<LocalRuntime, "modelConnection">,
	request: Pick<Request, "method" | "headers">,
	routePath: string
): Response | null {
	if (ABSENT.some((p) => under(routePath, `${CHAT_ROUTE_ROOT}${p}`))) {
		return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
	}
	// Only a page load moves: an API call keeps its own answer, which the page it came from can read.
	const isPage = request.method === "GET" && (request.headers.get("accept") ?? "").includes("text/html");
	const connection = runtime.modelConnection();
	if (isPage && !under(routePath, SETUP) && (!connection || connection.keyMissing)) {
		return new Response(null, { status: 303, headers: { location: `${base}/setup`, "cache-control": "no-store" } });
	}
	return null;
}
