// How many wrong passwords, or wrong sign-in codes, one account takes before that way in pauses. The
// per-address limit in betterAuth.ts is wide so that a venue behind one address can sign in, so these are
// the guards on the password and the code themselves.
//
// Two counters per account and kind. The strict one is per account and client address: one address gets
// TRIES_PER_ADDRESS_MAX tries a window. The account-wide one caps every address together at
// TRIES_PER_ACCOUNT_MAX an hour. A try the strict counter refuses never reaches the account-wide one, so one
// address can put at most 5 windows' worth (25) into an hour.
//
// A handful of addresses together can still fill the account-wide counter, so a browser that has signed in to
// the account before does not draw on it: a right password or code leaves a signed cookie naming the account
// (by an HMAC of its email and when its password last changed, never the email itself), and a try that carries
// it counts on its address's counter only. Strangers' tries can then pause the account for strangers, but not
// for a browser its owner has used. Changing or resetting the password retires every browser's cookie for the
// account.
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

/** Count one try from `address` and say whether it may go ahead. `knownBrowser`: see signedInHere. */
export async function countTry(
	kind: TryKind,
	email: string,
	address: string | null,
	now = Date.now(),
	knownBrowser = false
): Promise<boolean> {
	const fromAddress = tryKey(kind, email, address ?? "unknown");
	if (!(await bump(fromAddress, TRIES_PER_ADDRESS_MAX, TRIES_PER_ADDRESS_WINDOW_MS, now))) return false;
	if (knownBrowser) return true;
	return bump(tryKey(kind, email, null), TRIES_PER_ACCOUNT_MAX, TRIES_PER_ACCOUNT_WINDOW_MS, now);
}

/**
 * The right password or code was given: this address starts again from zero, and so does the account, unless
 * the try came from a browser signed in here before. Such a try never drew on the account-wide counter, and
 * clearing it would hand strangers a fresh ceiling each time the owner signs in.
 */
export async function clearTries(
	kind: TryKind,
	email: string,
	address: string | null,
	knownBrowser = false
): Promise<void> {
	const keys = [tryKey(kind, email, address ?? "unknown")];
	if (!knownBrowser) keys.push(tryKey(kind, email, null));
	await getDb().delete(rateLimit).where(inArray(rateLimit.key, keys));
}

/** The parts of Better Auth's endpoint context the signed-in-here cookie needs. */
export interface TryCookieContext {
	getSignedCookie(key: string, secret: string): Promise<string | false | null>;
	setSignedCookie(key: string, value: string, secret: string, options?: object): Promise<string>;
	context: {
		secret: string;
		createAuthCookie(name: string, attributes?: object): { name: string; attributes: object };
		internalAdapter: {
			findUserByEmail(
				email: string,
				options?: { includeAccounts: boolean },
			): Promise<{ accounts: { providerId: string; updatedAt: Date }[] } | null>;
		};
	};
}

const SIGNED_IN_HERE_COOKIE = "signed_in_here";
const SIGNED_IN_HERE_MS = 180 * 24 * 60 * 60_000;
/** Accounts one browser is remembered for, newest first; older ones drop off. */
const SIGNED_IN_HERE_ACCOUNTS_MAX = 5;

/**
 * The account's name in the cookie: an HMAC of its email and when its password row last changed, so the
 * cookie holds no email, and changing or resetting the password retires every browser's tag.
 */
async function accountTag(ctx: TryCookieContext, email: string): Promise<string> {
	const secret = String(config.BETTER_AUTH_SECRET ?? "");
	const who = email.trim().toLowerCase();
	const found = await ctx.context.internalAdapter.findUserByEmail(who, { includeAccounts: true });
	const changed = found?.accounts.find((a) => a.providerId === "credential")?.updatedAt;
	const since = changed ? new Date(changed).getTime() : 0;
	return createHmac("sha256", secret).update(`signed-in-here:${who}:${since}`).digest("base64url");
}

/** One account tag: a SHA-256 HMAC in unpadded base64url, which has no "." to split on. */
const ACCOUNT_TAG = /^[A-Za-z0-9_-]{43}$/;

/** The tags in this browser's signed cookie; anything not shaped like a tag is dropped, never matched. */
async function heldTags(ctx: TryCookieContext): Promise<string[]> {
	const cookie = ctx.context.createAuthCookie(SIGNED_IN_HERE_COOKIE);
	const held = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
	return held ? held.split(".").filter((t) => ACCOUNT_TAG.test(t)) : [];
}

/** Whether the browser sending this request has given the right password or code for `email` before. */
export async function signedInHere(ctx: TryCookieContext, email: string): Promise<boolean> {
	return (await heldTags(ctx)).includes(await accountTag(ctx, email));
}

/** Set on the response to a right password or code, restarting the cookie's lifetime. */
export async function rememberSignedInHere(ctx: TryCookieContext, email: string): Promise<void> {
	const cookie = ctx.context.createAuthCookie(SIGNED_IN_HERE_COOKIE, { maxAge: SIGNED_IN_HERE_MS / 1000 });
	const tag = await accountTag(ctx, email);
	const tags = [tag, ...(await heldTags(ctx)).filter((t) => t !== tag)].slice(0, SIGNED_IN_HERE_ACCOUNTS_MAX);
	await ctx.setSignedCookie(cookie.name, tags.join("."), ctx.context.secret, cookie.attributes);
}
