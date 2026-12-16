// Password or code sign-in pausing for an account after too many wrong tries (server/db/passwordTryRate.ts).
// The sign-in page and the server share the codes and the words.
export const PASSWORD_TRIES_CODE = "TOO_MANY_PASSWORD_TRIES";
export const PASSWORD_TRIES_MESSAGE = "Too many wrong passwords for this account. Wait up to an hour, then try again.";
export const CODE_TRIES_CODE = "TOO_MANY_CODE_TRIES";
export const CODE_TRIES_MESSAGE = "Too many wrong codes for this account. Wait up to an hour, then send a new code.";
