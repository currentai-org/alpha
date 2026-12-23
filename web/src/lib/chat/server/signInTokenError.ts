/** Why a person's token could not be used. The codes are the `reason` a refused request carries to the client. */
export type SignInTokenCode =
	/** Nobody is signed in through the organisation, or the provider ended the sign-in. */
	| "sign_in_required"
	/** The provider could not be asked, so whether the sign-in still stands is unknown. */
	| "sign_in_unavailable";

const MESSAGES: Record<SignInTokenCode, string> = {
	sign_in_required: "Your sign-in has ended. Sign in again to continue.",
	sign_in_unavailable: "Your sign-in could not be renewed. Try again in a moment, or sign in again.",
};

export class SignInTokenError extends Error {
	constructor(readonly code: SignInTokenCode) {
		super(MESSAGES[code]);
		this.name = "SignInTokenError";
	}
}
