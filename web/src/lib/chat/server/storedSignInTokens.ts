/**
 * What `account` keeps of the tokens a sign-in provider returns.
 *
 * Better Auth encrypts the access and refresh tokens with BETTER_AUTH_SECRET when `encryptOAuthTokens` is on,
 * and reads a token stored before that as it is. It writes the ID token as received either way, and nothing
 * here reads it back, so it is not stored. Each sign-in writes its row's tokens again, so an older row takes
 * this form at its person's next sign-in.
 *
 * Signing in finds the row by provider and account id and never decrypts what it holds, so a changed secret
 * refuses nobody; the old tokens can't be read until that sign-in replaces them.
 */
export const encryptOAuthTokens = true;

/** The write with no ID token. A write that names none (a password account, a password change) is left alone. */
async function withoutIdToken(account: { idToken?: string | null | undefined }) {
	if (!account.idToken) return;
	return { data: { idToken: null } };
}

export const accountTokenHooks = {
	create: { before: withoutIdToken },
	update: { before: withoutIdToken },
};
