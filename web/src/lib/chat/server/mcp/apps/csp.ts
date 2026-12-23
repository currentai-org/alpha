// The Content-Security-Policy an MCP App's UI runs under, built from the domains its resource declares
// (`_meta.ui.csp`, MCP Apps 2026-01-26). It is sent as a header on the proxy page, and the app's own frame is
// a srcdoc inside that page, so the frame inherits it and no script in the app can loosen it.
import type { McpAppCsp } from "$lib/chat/mcpApps/payload";

// One origin and nothing else: scheme, host with at most a leading wildcard label, optional port. No path,
// no quote, no space and no semicolon, so a declared domain cannot end the directive and start its own.
const HOST = String.raw`(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](?::\d{1,5})?`;
const HTTP_SOURCE = new RegExp(`^https://${HOST}$`, "i");
const CONNECT_SOURCE = new RegExp(`^(?:https|wss)://${HOST}$`, "i");
const MAX_DOMAINS = 20;

const list = (raw: unknown, allowed: RegExp): string[] =>
	Array.isArray(raw)
		? [...new Set(raw.filter((d): d is string => typeof d === "string" && allowed.test(d)))].slice(0, MAX_DOMAINS)
		: [];

/** The declared domains that are plain secure origins. Anything else is dropped, never repaired. */
export function cleanCsp(raw: unknown): McpAppCsp {
	const csp = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const out: McpAppCsp = {};
	const connectDomains = list(csp.connectDomains, CONNECT_SOURCE);
	const resourceDomains = list(csp.resourceDomains, HTTP_SOURCE);
	const frameDomains = list(csp.frameDomains, HTTP_SOURCE);
	const baseUriDomains = list(csp.baseUriDomains, HTTP_SOURCE);
	if (connectDomains.length) out.connectDomains = connectDomains;
	if (resourceDomains.length) out.resourceDomains = resourceDomains;
	if (frameDomains.length) out.frameDomains = frameDomains;
	if (baseUriDomains.length) out.baseUriDomains = baseUriDomains;
	return out;
}

/**
 * The policy for one app. Tighter than the spec's default in one way it allows: `'self'` is left out, since
 * it would mean the sandbox origin, which has nothing for an app to load.
 */
export function appCspHeader(raw: unknown, appOrigin: string): string {
	const csp = cleanCsp(raw);
	const and = (own: string, domains: string[] | undefined) => [own, ...(domains ?? [])].filter(Boolean).join(" ");
	const orNone = (domains: string[] | undefined) => (domains?.length ? domains.join(" ") : "'none'");
	return [
		"default-src 'none'",
		`script-src ${and("'unsafe-inline'", csp.resourceDomains)}`,
		`style-src ${and("'unsafe-inline'", csp.resourceDomains)}`,
		`img-src ${and("data:", csp.resourceDomains)}`,
		`font-src ${and("data:", csp.resourceDomains)}`,
		`media-src ${and("data:", csp.resourceDomains)}`,
		`connect-src ${orNone(csp.connectDomains)}`,
		`frame-src ${orNone(csp.frameDomains)}`,
		`base-uri ${orNone(csp.baseUriDomains)}`,
		"object-src 'none'",
		"form-action 'none'",
		`frame-ancestors ${appOrigin}`,
	].join("; ");
}

/** `policy` with `origin` allowed in frame-src, so the chat page may frame the proxy. The page's own policy is
 *  fixed at build time and the sandbox origin is a deployment's setting, so it is added as the page is sent. */
export function withFrameSource(policy: string, origin: string): string {
	const directives = policy.split(";").map((d) => d.trim());
	const at = directives.findIndex((d) => /^frame-src(\s|$)/i.test(d));
	if (at === -1) return policy;
	if (!directives[at].split(/\s+/).includes(origin)) directives[at] = `${directives[at]} ${origin}`;
	return directives.join("; ");
}
