/**
 * The signed-in person's access token from the organisation's sign-in provider, renewed before it expires.
 *
 * The tokens live only in Better Auth's `account` row, encrypted. Nothing here keeps a readable copy between
 * calls or writes one to a log: failures are logged as the provider's error code.
 *
 * A provider may accept a refresh token once (Keycloak's "Revoke Refresh Token"), and spending it twice ends
 * the person's session. So one renewal runs per person at a time: a promise shared inside this process, and a
 * database lock across processes, whose loser waits and reads the token the winner stored.
 */
import * as oidc from "openid-client";
import { and, desc, eq, lt } from "drizzle-orm";
import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import { config } from "$lib/chat/server/config";
import { getDb } from "$lib/chat/server/db/client";
import { account, semaphores } from "$lib/chat/server/db/schema";
import { acquireLock, releaseLock } from "$lib/chat/server/dbLock";
import { logger } from "$lib/chat/server/logger";
import { ORG_OIDC_ENV_KEYS, ORG_OIDC_PROVIDER_ID, orgOidcProvider } from "$lib/chat/server/orgOidc";
import { SignInTokenError } from "$lib/chat/server/signInTokenError";

/** A token this close to its end is renewed first, so it is still good when the gateway checks it. */
const RENEW_BEFORE_MS = 15_000;
/** With no `expires_in` from the provider, how long after it was stored a token is taken to last. */
const ASSUMED_LIFETIME_MS = 60_000;
const PROVIDER_TIMEOUT_S = 10;
/** Longer than one renewal can take, shorter than the lock's own 30 s life. */
const LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 100;
/** After the provider ends a sign-in, how long before it is asked about the same one again. */
const ENDED_RECHECK_MS = 30_000;

type SignIn = {
	id: string;
	accessToken: string | null;
	refreshToken: string | null;
	expiresAt: number;
};

const renewing = new Map<string, Promise<string>>();
/** The stored (encrypted) refresh token the provider last refused, per person. */
const ended = new Map<string, { refreshToken: string; at: number }>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function readSignIn(userId: string): Promise<SignIn | null> {
	const [row] = await getDb()
		.select({
			id: account.id,
			accessToken: account.accessToken,
			refreshToken: account.refreshToken,
			accessTokenExpiresAt: account.accessTokenExpiresAt,
			updatedAt: account.updatedAt,
		})
		.from(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, ORG_OIDC_PROVIDER_ID)))
		.orderBy(desc(account.updatedAt))
		.limit(1);
	if (!row) return null;
	return {
		id: row.id,
		accessToken: row.accessToken,
		refreshToken: row.refreshToken,
		expiresAt: row.accessTokenExpiresAt?.getTime() ?? row.updatedAt.getTime() + ASSUMED_LIFETIME_MS,
	};
}

// Imported at call time: betterAuth.ts reads its whole config at import, and most callers never get here.
// Typed as the helpers take it: ours is the same context under our own narrower options.
type AuthContext = Parameters<typeof decryptOAuthToken>[1];
const authContext = async () =>
	(await (await import("$lib/chat/server/betterAuth")).getAuth().$context) as unknown as AuthContext;

/** The stored token in the clear, or null when it cannot be read (the auth secret changed since). */
async function readable(stored: string): Promise<string | null> {
	try {
		return (await decryptOAuthToken(stored, await authContext())) || null;
	} catch {
		return null;
	}
}

/** The stored access token when it has at least `leftMs` to run. */
async function usable(row: SignIn | null, leftMs: number): Promise<string | null> {
	if (!row?.accessToken || row.expiresAt - Date.now() < leftMs) return null;
	return readable(row.accessToken);
}

let provider: Promise<oidc.Configuration> | null = null;

/** The provider's configuration, read once from its discovery document. A failed read is not kept. */
function providerConfiguration(): Promise<oidc.Configuration> {
	provider ??= (async () => {
		const org = orgOidcProvider(Object.fromEntries(ORG_OIDC_ENV_KEYS.map((k) => [k, config[k]])));
		if (!org.register) throw new Error("no organisation sign-in is configured");
		const { discoveryUrl, clientId, clientSecret } = org.config;
		const url = new URL(discoveryUrl as string);
		return oidc.discovery(url, clientId, undefined, oidc.ClientSecretPost(clientSecret as string), {
			timeout: PROVIDER_TIMEOUT_S,
			// orgOidcProvider only lets plain http through for a provider on this machine.
			...(url.protocol === "http:" ? { execute: [oidc.allowInsecureRequests] } : {}),
		});
	})().catch((e) => {
		provider = null;
		throw e;
	});
	return provider;
}

/** The OAuth error code a failed renewal carried, or what kind of failure it was. Never the response body. */
function failureCode(e: unknown): string {
	if (e instanceof oidc.ResponseBodyError) return e.error;
	const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown };
	return typeof code === "string" ? code : typeof name === "string" ? name : "unknown";
}

/** Spends the row's refresh token and stores what came back. The caller holds the person's lock. */
async function renewStored(userId: string, row: SignIn): Promise<string> {
	const before = ended.get(userId);
	if (before && before.refreshToken === row.refreshToken && Date.now() - before.at < ENDED_RECHECK_MS) {
		throw new SignInTokenError("sign_in_required");
	}
	const refreshToken = row.refreshToken && (await readable(row.refreshToken));
	if (!row.refreshToken || !refreshToken) throw new SignInTokenError("sign_in_required");

	let tokens: Awaited<ReturnType<typeof oidc.refreshTokenGrant>>;
	try {
		tokens = await oidc.refreshTokenGrant(await providerConfiguration(), refreshToken);
	} catch (e) {
		const code = failureCode(e);
		if (code === "invalid_grant") {
			ended.set(userId, { refreshToken: row.refreshToken, at: Date.now() });
			logger.info({ code }, "[gateway-sign-in] the provider ended this sign-in");
			throw new SignInTokenError("sign_in_required");
		}
		logger.error({ code }, "[gateway-sign-in] a person's token could not be renewed");
		// Still inside its lifetime: the gateway decides, as it would have a few seconds ago.
		const current = await usable(row, 1_000);
		if (current) return current;
		throw new SignInTokenError("sign_in_unavailable");
	}

	ended.delete(userId);
	const ctx = await authContext();
	const now = new Date();
	// Only over the token just spent. A sign-in that finished meanwhile wrote newer ones, and keeps them.
	await getDb()
		.update(account)
		.set({
			accessToken: await setTokenUtil(tokens.access_token, ctx),
			...(tokens.refresh_token ? { refreshToken: await setTokenUtil(tokens.refresh_token, ctx) } : {}),
			accessTokenExpiresAt: tokens.expires_in === undefined ? null : new Date(now.getTime() + tokens.expires_in * 1000),
			updatedAt: now,
		})
		.where(and(eq(account.id, row.id), eq(account.refreshToken, row.refreshToken)));
	return tokens.access_token;
}

/** One renewal, under the person's lock, or the token another server stored while this one waited. */
async function renew(userId: string): Promise<string> {
	const key = `sign-in-token:${userId}`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		// A server that died holding the lock leaves its row until the daily cleanup.
		await getDb()
			.delete(semaphores)
			.where(and(eq(semaphores.key, key), lt(semaphores.deleteAt, new Date())));
		const lock = await acquireLock(key);
		if (lock) {
			try {
				const row = await readSignIn(userId);
				const current = await usable(row, RENEW_BEFORE_MS);
				if (current) return current;
				if (!row) throw new SignInTokenError("sign_in_required");
				return await renewStored(userId, row);
			} finally {
				await releaseLock(key, lock);
			}
		}
		await sleep(LOCK_POLL_MS);
		const row = await readSignIn(userId);
		const current = await usable(row, RENEW_BEFORE_MS);
		if (current) return current;
		if (Date.now() > deadline) {
			const last = await usable(row, 1_000);
			if (last) return last;
			throw new SignInTokenError("sign_in_unavailable");
		}
	}
}

/**
 * An access token for this person (Better Auth's user id) with time left on it. Throws SignInTokenError when
 * there is none to be had, which the caller must treat as a stop: there is no other credential to use.
 */
export async function personAccessToken(userId: string): Promise<string> {
	const row = await readSignIn(userId);
	if (!row) throw new SignInTokenError("sign_in_required");
	const current = await usable(row, RENEW_BEFORE_MS);
	if (current) return current;
	let pending = renewing.get(userId);
	if (!pending) {
		pending = renew(userId).finally(() => renewing.delete(userId));
		renewing.set(userId, pending);
	}
	return pending;
}
