// An account is made from a provider sign-in only when the provider says the address is verified.
//
// An email code signs in whoever holds the address's account. A provider that reports an address its holder never confirmed (an organisation's own login with
// self-registration, say) would let anyone make the account for someone else's address first, keep their
// provider login on it, and wait for the real holder to sign in by code and work inside it. So a first
// sign-in through a provider is refused unless the provider marks the address verified. Better Auth
// carries the provider's own flag here (genericOAuth reads `email_verified ?? false`).
//
// Only account creation is refused. A returning sign-in already found by the provider's own id, and the
// explicit link from Settings, are unchanged.

export const SIGN_UP_EMAIL_NOT_VERIFIED = "sign_up_email_not_verified";

type ValidateData = {
	user: { emailVerified?: boolean };
	source: { action: string; method: string };
};

/** For Better Auth's `user.validateUserInfo`: the refusal for a provider sign-up on an unverified address. */
export function refuseUnverifiedSignUp(data: ValidateData): { error: string; errorDescription: string } | undefined {
	if (data.source.method !== "oauth" || data.source.action !== "create-user") return undefined;
	if (data.user.emailVerified === true) return undefined;
	return {
		error: SIGN_UP_EMAIL_NOT_VERIFIED,
		errorDescription: "The provider has not verified this email address, so no account was made.",
	};
}
