// Shared by the server's refusal (server/selfHostSignUp.ts) and the sign-in page that shows it
// (routes/chat/login/+page.svelte), so the two say the same thing.

/** The error code Better Auth's sign-up route answers with once password sign-up has closed. */
export const SIGN_UP_CLOSED_CODE = "SIGN_UP_CLOSED";

export const SIGN_UP_CLOSED_MESSAGE =
	"Sign-up is closed on this server. Ask the person who runs it to create an account for you.";

/** The error code Better Auth's sign-up route answers with when the first account's setup code is missing or wrong. */
export const SETUP_CODE_CODE = "SETUP_CODE_REQUIRED";

export const SETUP_CODE_MESSAGE =
	"The first account on this server needs its setup code. deploy/setup.sh printed it, and deploy/first-sign-up-code.sh prints it again from the stack's .env.";

/** The request header the sign-in page sends the setup code in. */
export const SETUP_CODE_HEADER = "x-alpha-setup-code";
