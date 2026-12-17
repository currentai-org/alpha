// Password or code sign-in pausing for an account after too many wrong tries (server/db/passwordTryRate.ts).
// The sign-in page and the server share the codes and the words.
export const PASSWORD_TRIES_CODE = "TOO_MANY_PASSWORD_TRIES";
export const PASSWORD_TRIES_MESSAGE = "Too many wrong passwords for this account. Wait up to an hour, then try again.";
export const CODE_TRIES_CODE = "TOO_MANY_CODE_TRIES";
export const CODE_TRIES_MESSAGE = "Too many wrong codes for this account. Wait up to an hour, then send a new code.";
// A self-host with no mailer refuses every sign-in code route (betterAuth.ts codeSignInOff).
export const CODE_SIGN_IN_OFF_CODE = "CODE_SIGN_IN_OFF";
export const CODE_SIGN_IN_OFF_MESSAGE = "This server signs in with email and password, not with a code sent by email.";
