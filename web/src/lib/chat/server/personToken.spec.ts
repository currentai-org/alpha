/**
 * A person's access token: used while it is good, renewed before it ends, and never replaced by anything
 * else when it cannot be. Real Postgres and Better Auth's own stored form, against a provider on this
 * machine that accepts each refresh token once, as Keycloak does with "Revoke Refresh Token" on.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

const H = vi.hoisted(() => ({
	cfg: { BETTER_AUTH_SECRET: "test-only-secret-never-used-outside-this-spec-file-32ch" } as Record<string, string>,
	logged: [] as string[],
}));
vi.mock("$lib/chat/server/config", async (importOriginal) => {
	const real = await importOriginal<typeof import("$lib/chat/server/config")>();
	return {
		...real,
		config: new Proxy(real.config, { get: (t, p, r) => (typeof p === "string" && p in H.cfg ? H.cfg[p] : Reflect.get(t, p, r)) }),
	};
});
vi.mock("$lib/chat/server/logger", async () => {
	const { inspect } = await import("node:util");
	const log = (...args: unknown[]) => void H.logged.push(inspect(args, { depth: 8 }));
	return { logger: { info: log, warn: log, error: log, debug: log } };
});

import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { getDb } from "$lib/chat/server/db/client";
import { account, semaphores, user } from "$lib/chat/server/db/schema";
import { newId } from "$lib/chat/server/db/ids";
import { personAccessToken } from "./personToken";

const secret = () => H.cfg.BETTER_AUTH_SECRET;

/** The provider: one live refresh token per session, spent on use. */
let server: Server;
const provider = {
	/** refresh token → whose */
	live: new Map<string, string>(),
	asked: [] as string[],
	down: false,
	expiresIn: 300,
	delayMs: 0,
	minted: 0,
	mint(who: string) {
		const n = ++provider.minted;
		const refresh = `refresh-${who}-${n}`;
		provider.live.set(refresh, who);
		return { access: `access-${who}-${n}`, refresh };
	},
};

beforeAll(async () => {
	server = createServer((req, res) => {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const send = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (req.url === "/.well-known/openid-configuration")
			return send(200, { issuer: base, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` });
		let raw = "";
		req.on("data", (c: Buffer) => (raw += c));
		req.on("end", async () => {
			const sent = new URLSearchParams(raw).get("refresh_token") ?? "";
			provider.asked.push(sent);
			if (provider.delayMs) await new Promise((r) => setTimeout(r, provider.delayMs));
			if (provider.down) return send(503, { error: "temporarily_unavailable" });
			const who = provider.live.get(sent);
			if (!who) return send(400, { error: "invalid_grant", error_description: `Token is not active ${sent}` });
			provider.live.delete(sent);
			const next = provider.mint(who);
			send(200, { access_token: next.access, refresh_token: next.refresh, token_type: "Bearer", expires_in: provider.expiresIn });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	Object.assign(H.cfg, {
		OIDC_ISSUER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		OIDC_CLIENT_ID: "alpha",
		OIDC_CLIENT_SECRET: "fixture-client-secret",
	});
});
afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

const people: string[] = [];
beforeEach(() => {
	Object.assign(provider, { asked: [], down: false, expiresIn: 300, delayMs: 0 });
	provider.live.clear();
	H.logged.length = 0;
});
afterEach(async () => {
	while (people.length) await getDb().delete(user).where(eq(user.id, people.pop()!));
});

/** Someone signed in through the organisation, whose access token has `leftMs` to run. */
async function signedIn(who: string, leftMs: number) {
	const id = newId();
	people.push(id);
	await getDb().insert(user).values({ id, name: who, email: `${id}@example.org`, emailVerified: true });
	const held = provider.mint(who);
	const enc = (data: string) => symmetricEncrypt({ key: secret(), data });
	await getDb().insert(account).values({
		id: newId(),
		accountId: `sub-${id}`,
		providerId: "org-oidc",
		userId: id,
		accessToken: await enc(held.access),
		refreshToken: await enc(held.refresh),
		accessTokenExpiresAt: new Date(Date.now() + leftMs),
	});
	const mine = and(eq(account.userId, id), eq(account.providerId, "org-oidc"));
	return {
		id,
		held,
		row: async () => (await getDb().select().from(account).where(mine))[0],
		set: (values: Partial<typeof account.$inferInsert>) => getDb().update(account).set(values).where(mine),
		enc,
	};
}

describe.sequential("a person's access token", () => {
	it("is used as it is while it has time left, and the provider is not asked", async () => {
		const ada = await signedIn("ada", 60_000);
		expect(await personAccessToken(ada.id)).toBe(ada.held.access);
		expect(provider.asked).toEqual([]);
	});

	it("is renewed before it ends, and the new pair is stored encrypted for the next call", async () => {
		const ada = await signedIn("ada", 10_000);
		const token = await personAccessToken(ada.id);
		expect(token).not.toBe(ada.held.access);
		expect(provider.asked).toEqual([ada.held.refresh]);
		const row = await ada.row();
		expect(JSON.stringify(row)).not.toMatch(/access-ada|refresh-ada/);
		expect(await symmetricDecrypt({ key: secret(), data: row.accessToken! })).toBe(token);
		expect(provider.live.has(await symmetricDecrypt({ key: secret(), data: row.refreshToken! }))).toBe(true);
		expect(row.accessTokenExpiresAt!.getTime() - Date.now()).toBeGreaterThan(290_000);
		expect(await personAccessToken(ada.id)).toBe(token);
		expect(provider.asked).toHaveLength(1);
	});

	it("is renewed once however many calls need it together, so a single-use refresh token is not spent twice", async () => {
		const ada = await signedIn("ada", 0);
		provider.delayMs = 100;
		const tokens = await Promise.all(Array.from({ length: 12 }, () => personAccessToken(ada.id)));
		expect(new Set(tokens).size).toBe(1);
		expect(provider.asked).toEqual([ada.held.refresh]);
	});

	it("is renewed once across two servers, and the second takes what the first stored", async () => {
		const ada = await signedIn("ada", 0);
		provider.delayMs = 200;
		vi.resetModules();
		const other = await import("./personToken");
		expect(other.personAccessToken).not.toBe(personAccessToken);
		const [a, b] = await Promise.all([personAccessToken(ada.id), other.personAccessToken(ada.id)]);
		expect(a).toBe(b);
		expect(provider.asked).toEqual([ada.held.refresh]);
	});

	it("is still renewed when a server died holding the lock", async () => {
		const ada = await signedIn("ada", 0);
		const key = `sign-in-token:${ada.id}`;
		await getDb().insert(semaphores).values({ id: newId(), key, deleteAt: new Date(Date.now() - 1000), doc: {} });
		expect(await personAccessToken(ada.id)).toMatch(/^access-ada-/);
		expect(await getDb().select().from(semaphores).where(eq(semaphores.key, key))).toEqual([]);
	});

	it("belongs to that person: two people renewing together each get their own", async () => {
		const [ada, ben] = [await signedIn("ada", 0), await signedIn("ben", 0)];
		const [a, b] = await Promise.all([personAccessToken(ada.id), personAccessToken(ben.id)]);
		expect(a).toMatch(/^access-ada-/);
		expect(b).toMatch(/^access-ben-/);
	});

	it("does not overwrite a newer sign-in that finished while it was being renewed", async () => {
		const ada = await signedIn("ada", 0);
		provider.delayMs = 200;
		const renewing = personAccessToken(ada.id);
		await vi.waitFor(() => expect(provider.asked).toHaveLength(1));
		const newer = provider.mint("ada");
		await ada.set({ accessToken: await ada.enc(newer.access), refreshToken: await ada.enc(newer.refresh), accessTokenExpiresAt: new Date(Date.now() + 60_000) });
		await renewing;
		expect(await personAccessToken(ada.id)).toBe(newer.access);
	});
});

describe.sequential("a person's access token that cannot be renewed", () => {
	it("asks them to sign in once the provider has ended their sign-in, and does not keep asking the provider", async () => {
		const ada = await signedIn("ada", 0);
		provider.live.clear(); // disabled, or signed out by an admin
		await expect(personAccessToken(ada.id)).rejects.toMatchObject({ code: "sign_in_required" });
		await expect(personAccessToken(ada.id)).rejects.toMatchObject({ code: "sign_in_required" });
		expect(provider.asked).toHaveLength(1);
	});

	it("works again as soon as they sign in again", async () => {
		const ada = await signedIn("ada", 0);
		provider.live.clear();
		await expect(personAccessToken(ada.id)).rejects.toMatchObject({ code: "sign_in_required" });
		const newer = provider.mint("ada");
		await ada.set({ accessToken: await ada.enc(newer.access), refreshToken: await ada.enc(newer.refresh), accessTokenExpiresAt: new Date(Date.now() + 60_000) });
		expect(await personAccessToken(ada.id)).toBe(newer.access);
	});

	it("asks them to sign in when they never signed in through the organisation, or left no refresh token", async () => {
		await expect(personAccessToken(newId())).rejects.toMatchObject({ code: "sign_in_required" });
		const ada = await signedIn("ada", 0);
		await ada.set({ refreshToken: null });
		await expect(personAccessToken(ada.id)).rejects.toMatchObject({ code: "sign_in_required" });
		expect(provider.asked).toEqual([]);
	});

	it("is still used for its last seconds when the provider is down, and stops after them", async () => {
		const ada = await signedIn("ada", 8_000);
		provider.down = true;
		expect(await personAccessToken(ada.id)).toBe(ada.held.access);
		await ada.set({ accessTokenExpiresAt: new Date(Date.now() - 1) });
		await expect(personAccessToken(ada.id)).rejects.toMatchObject({ code: "sign_in_unavailable" });
	});

	it("puts no token and no secret in a log line", async () => {
		const ada = await signedIn("ada", 0);
		provider.down = true;
		await personAccessToken(ada.id).catch(() => {});
		provider.down = false;
		provider.live.clear();
		await personAccessToken(ada.id).catch(() => {});
		expect(H.logged.length).toBeGreaterThanOrEqual(2);
		expect(H.logged.join("\n")).not.toMatch(/access-ada|refresh-ada|fixture-client-secret/);
	});
});
