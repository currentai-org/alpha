/**
 * How a new session was made, named from the auth route that made it, for the `via` field of the
 * `[security] sign-in` line. A count of sign-ins by method then reads from the app's own log alone.
 *
 * Social providers (Google, GitHub) finish on `/callback/<provider>`, genericOAuth providers (Hugging
 * Face, an organisation login) on `/oauth2/callback/<provider>`; both name the provider. A session made
 * anywhere else (an admin impersonating, a route added later) reads "other".
 */
export function signInMethod(pathname: string): string {
	const callback = /\/(?:oauth2\/)?callback\/([^/]+)\/?$/.exec(pathname);
	if (callback) return callback[1];
	if (/\/passkey\/verify-authentication\/?$/.test(pathname)) return "passkey";
	if (/\/sign-in\/email-otp\/?$/.test(pathname)) return "email-otp";
	if (/\/sign-in\/email\/?$/.test(pathname)) return "password";
	if (/\/sign-up\/email\/?$/.test(pathname)) return "sign-up";
	return "other";
}
