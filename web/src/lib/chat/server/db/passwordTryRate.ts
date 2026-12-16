// How many wrong passwords, or wrong sign-in codes, one account takes before that way in pauses. The
// per-address limit in betterAuth.ts is wide so that a venue behind one address can sign in, so these are
// the guards on the password and the code themselves.
//
// Two counters per account and kind. The strict one is per account and client address: one address gets
// TRIES_PER_ADDRESS_MAX tries a window. The account-wide one caps every address together at
// TRIES_PER_ACCOUNT_MAX an hour. A try the strict counter refuses never reaches the account-wide one, so one
// address can put at most 5 windows' worth (25) into an hour and cannot pause the account for anyone else.
//
// A try is counted before its password or code is checked, in one statement, so tries sent at the same moment
// are each counted too. A window is fixed from its first try and refused tries do not extend it. An address
// with no account is counted the same way, so the answer does not say whether one exists. A code counter is per
// account, not per code, so sending a new code does not start it again.
import { createHmac } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import { config } from "$lib/chat/server/config";
import { getDb } from "$lib/chat/server/db/client";
import { newId } from "$lib/chat/server/db/ids";
import { rateLimit } from "$lib/chat/server/db/schema";

export type TryKind = "password" | "code";

export const TRIES_PER_ADDRESS_MAX = 5;
export const TRIES_PER_ADDRESS_WINDOW_MS = 15 * 60_000;
export const TRIES_PER_ACCOUNT_MAX = 30;
export const TRIES_PER_ACCOUNT_WINDOW_MS = 60 * 60_000;

/**
 * A counter's row key. `address` null is the account-wide counter; a request whose address Better Auth
 * can't read counts under one shared unknown address. Hashed: rate_limit holds no email or address.
 */
export function tryKey(kind: TryKind, email: string, address: string | null): string {
	const secret = String(config.BETTER_AUTH_SECRET ?? "");
	const who = email.trim().toLowerCase();
	const scope = address === null ? "account" : `address:${address}`;
	const hash = createHmac("sha256", secret).update(`${kind}-try:${who}|${scope}`).digest("base64url");
	return `${kind}-try|${hash}`;
}

/**
 * Count one try on one counter and say whether it is within the limit. last_request holds the end of the
 * window, not the time of the try: Better Auth deletes rows of this table whose last_request is over a
 * minute or so old.
 */
async function bump(key: string, max: number, windowMs: number, now: number): Promise<boolean> {
	const ends = now + windowMs;
	const over = sql`${rateLimit.lastRequest} <= ${now}`;
	const [row] = await getDb()
		.insert(rateLimit)
		.values({ id: newId(), key, count: 1, lastRequest: ends })
		.onConflictDoUpdate({
			target: rateLimit.key,
			set: {
				count: sql`case when ${over} then 1 else ${rateLimit.count} + 1 end`,
				lastRequest: sql`case when ${over} then ${ends} else ${rateLimit.lastRequest} end`,
			},
		})
		.returning({ count: rateLimit.count });
	return row.count <= max;
}

/** Count one try from `address` and say whether it may go ahead. */
export async function countTry(
	kind: TryKind,
	email: string,
	address: string | null,
	now = Date.now()
): Promise<boolean> {
	const fromAddress = tryKey(kind, email, address ?? "unknown");
	if (!(await bump(fromAddress, TRIES_PER_ADDRESS_MAX, TRIES_PER_ADDRESS_WINDOW_MS, now))) return false;
	return bump(tryKey(kind, email, null), TRIES_PER_ACCOUNT_MAX, TRIES_PER_ACCOUNT_WINDOW_MS, now);
}

/** The right password or code was given: the account and this address start again from zero. */
export async function clearTries(kind: TryKind, email: string, address: string | null): Promise<void> {
	const keys = [tryKey(kind, email, null), tryKey(kind, email, address ?? "unknown")];
	await getDb().delete(rateLimit).where(inArray(rateLimit.key, keys));
}
