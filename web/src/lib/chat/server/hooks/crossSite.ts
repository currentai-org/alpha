// Which writes from another site handle.ts refuses before they reach a route. Pure, so crossSite.spec.ts
// can drive every case without the rest of the hook.
//
// A browser sends Origin on every POST, PUT, PATCH and DELETE, so a write that carries the session cookie
// and names another origin, or the opaque `null` a sandboxed frame sends, came from another site and is
// refused whatever its content type. A form POST must also name its origin, as before. A write with no
// cookie is a token caller's, and one with neither Origin nor a form body is not a browser's; both pass.

const FORM_CONTENT_TYPES = ["multipart/form-data", "application/x-www-form-urlencoded", "text/plain"];
const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

/** The host of `origin`, or null for `null`, an empty value or anything that is not a URL. */
function hostOf(origin: string): string | null {
	try {
		return new URL(origin).host || null;
	} catch {
		return null;
	}
}

/**
 * The reason to refuse this request with 403, or null to let it through. The request's own host and
 * `publicOrigin` (PUBLIC_ORIGIN, when set) both count as this site.
 */
export function crossSiteRefusal(request: Request, publicOrigin?: string): string | null {
	const method = request.method.toUpperCase();
	if (SAFE_METHODS.includes(method)) return null;
	const origin = request.headers.get("origin");
	const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
	const formPost = method === "POST" && FORM_CONTENT_TYPES.includes(contentType);
	const withCookie = Boolean(request.headers.get("cookie"));
	if (!formPost && !withCookie) return null;
	if (origin === null) return formPost ? "Non-JSON form requests need to have an origin" : null;
	const ownHosts = [new URL(request.url).host, ...(publicOrigin ? [hostOf(publicOrigin)] : [])];
	const host = hostOf(origin);
	if (host === null || !ownHosts.includes(host)) return `Invalid origin for ${method} request`;
	return null;
}
