// How many wrong passwords one account takes before password sign-in pauses for it, whatever address the
// tries come from. The per-address limit in betterAuth.ts is wide so that a venue behind one address can
// sign in, so this is the guard on the password itself.
//
// A try is counted before its password is checked, in one statement, so tries sent at the same moment are
// each counted too. The window is fixed from the first try and refused tries do not extend it. An address
// with no account is counted the same way, so the answer does not say whether one exists.
import { createHmac } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { config } from "$lib/chat/server/config";
import { getDb } from "$lib/chat/server/db/client";
import { newId } from "$lib/chat/server/db/ids";
import { rateLimit } from "$lib/chat/server/db/schema";

export const PASSWORD_TRIES_MAX = 10;
export const PASSWORD_TRIES_WINDOW_MS = 15 * 60_000;

/** The counter's row key. The address is hashed: rate_limit holds no email. */
export function passwordTryKey(email: string): string {
	const secret = String(config.BETTER_AUTH_SECRET ?? "");
	const hash = createHmac("sha256", secret).update(`password-try:${email.trim().toLowerCase()}`).digest("base64url");
	return `password-try|${hash}`;
}

/**
 * Count one try and say whether it may go ahead. last_request holds the end of the window, not the time
 * of the try: Better Auth deletes rows of this table whose last_request is over a minute or so old.
 */
export async function countPasswordTry(email: string, now = Date.now()): Promise<boolean> {
	const ends = now + PASSWORD_TRIES_WINDOW_MS;
	const over = sql`${rateLimit.lastRequest} <= ${now}`;
	const [row] = await getDb()
		.insert(rateLimit)
		.values({ id: newId(), key: passwordTryKey(email), count: 1, lastRequest: ends })
		.onConflictDoUpdate({
			target: rateLimit.key,
			set: {
				count: sql`case when ${over} then 1 else ${rateLimit.count} + 1 end`,
				lastRequest: sql`case when ${over} then ${ends} else ${rateLimit.lastRequest} end`,
			},
		})
		.returning({ count: rateLimit.count });
	return row.count <= PASSWORD_TRIES_MAX;
}

/** The right password was given: the account starts again from zero. */
export async function clearPasswordTries(email: string): Promise<void> {
	await getDb().delete(rateLimit).where(eq(rateLimit.key, passwordTryKey(email)));
}
