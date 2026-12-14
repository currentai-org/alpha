// Which address a request is counted under. Behind a proxy every connection comes from the proxy, so the
// Node server reads the visitor's address from the header ADDRESS_HEADER names, XFF_DEPTH places from its end
// (adapter-node). Both are unset with no proxy, where a caller could write any address into that header.
import type { RequestEvent } from "@sveltejs/kit";
import { logger } from "$lib/chat/server/logger";

let warned = false;

/** Warns once per process when a proxy names the visitor and nothing reads it: the per-address limits then
 *  count everyone as one visitor. Vercel's adapter reads the header itself. */
export function warnIfVisitorAddressUnread(headers: Headers, env: NodeJS.ProcessEnv = process.env): void {
	if (warned || env.ADDRESS_HEADER || env.VERCEL || !headers.has("x-forwarded-for")) return;
	warned = true;
	logger.warn(
		"[address] a request carries X-Forwarded-For and ADDRESS_HEADER is unset, so everyone behind your proxy " +
			"shares one per-address limit. Set ADDRESS_HEADER=X-Forwarded-For and XFF_DEPTH=1 in .env " +
			"(deploy/README.md, \"Behind a proxy\")."
	);
}

/** The request Better Auth reads. Its own per-address limits take X-Forwarded-For as sent, and share one
 *  count between everyone whose header holds two addresses, so with ADDRESS_HEADER set it gets the one
 *  address the rest of the app uses. */
export function requestWithVisitorAddress(
	event: Pick<RequestEvent, "request" | "getClientAddress">,
	env: NodeJS.ProcessEnv = process.env
): Request {
	if (!env.ADDRESS_HEADER) return event.request;
	const headers = new Headers(event.request.headers);
	try {
		headers.set("x-forwarded-for", event.getClientAddress());
	} catch {
		// The request came past the proxy, without the header: no address to count it under.
		headers.delete("x-forwarded-for");
	}
	return new Request(event.request, { headers });
}
