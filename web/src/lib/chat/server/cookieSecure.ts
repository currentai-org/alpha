/**
 * Whether the app's own cookies carry the Secure attribute.
 *
 * COOKIE_SECURE, when set, decides. Otherwise an https PUBLIC_ORIGIN means Secure, whatever
 * ALLOW_INSECURE_COOKIES says: browsers send a Secure cookie over https, so nothing breaks, and the
 * compose stacks default ALLOW_INSECURE_COOKIES to true for localhost. Without an https origin, cookies
 * are Secure unless this is dev or ALLOW_INSECURE_COOKIES is "true".
 *
 * Pure, so a test can exercise it without a live environment.
 */
export function cookieSecure(opts: {
	dev: boolean;
	cookieSecure: string | undefined;
	allowInsecureCookies: string | undefined;
	publicOrigin: string | undefined;
}): boolean {
	if (opts.cookieSecure === "true") return true;
	if (opts.cookieSecure === "false") return false;
	if (opts.publicOrigin?.startsWith("https://")) return true;
	return !(opts.dev || opts.allowInsecureCookies === "true");
}
