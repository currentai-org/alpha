/**
 * Wrong passwords and wrong sign-in codes for one account: one address gets a few a window, every address
 * together gets a ceiling an hour, and one address can't use up the ceiling for the others. A browser that
 * signed in to the account before is not held by that ceiling until the password changes. A new code does not
 * start the count again.
 * The app's own auth handler and real Postgres.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq, sql } from "drizzle-orm";

const settings = vi.hoisted((): Record<string, string | undefined> => ({
	ALPHA_EDITION: "selfhost",
	ALPHA_OPEN_SIGNUP: "true",
	BETTER_AUTH_SECRET: "test-only-secret-never-used-outside-this-spec-file-32ch",
	SMTP_URL: "",
	RESEND_API_KEY: "",
}));
vi.mock("$lib/chat/server/config", async (importOriginal) => {
	const real = await importOriginal<typeof import("$lib/chat/server/config")>();
	return {
		...real,
		config: new Proxy(real.config, {
			get: (target, prop, receiver) =>
				typeof prop === "string" && prop in settings ? settings[prop] : Reflect.get(target, prop, receiver),
		}),
	};
});
// Local dev, where a self-host with no mailer keeps the code routes (codeSignInOff in betterAuth.ts).
vi.mock("$app/env", () => ({ dev: true, building: false, browser: false, version: "test" }));
// Better Auth's SvelteKit plugin writes the session cookie to the request in scope.
vi.mock("$app/server", () => ({
	getRequestEvent: () => ({
		request: new Request("http://localhost:5173/chat/api/auth/sign-in/email"),
		cookies: { set: () => {} },
	}),
}));

import { getAuth } from "./betterAuth";
import { AUTH_BASE_PATH } from "$lib/chat/paths";
import { getDb } from "$lib/chat/server/db/client";
import { rateLimit, verification } from "$lib/chat/server/db/schema";
import {
	TRIES_PER_ACCOUNT_MAX,
	TRIES_PER_ADDRESS_MAX,
	TRIES_PER_ADDRESS_WINDOW_MS,
	tryKey,
} from "$lib/chat/server/db/passwordTryRate";
import { CODE_TRIES_CODE, PASSWORD_TRIES_CODE } from "$lib/chat/passwordTries";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";

const ACCOUNT = "owner@example.org";
const RIGHT = "the-right-password-1234";

/** POST to the auth handler from address `n`, carrying `cookie` when given. */
async function post(path: string, body: object, n: number, cookie?: string): Promise<Response> {
	return getAuth().handler(
		new Request(`http://localhost:5173${AUTH_BASE_PATH}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "http://localhost:5173",
				"x-forwarded-for": `198.51.${Math.floor(n / 250)}.${n % 250}`,
				...(cookie ? { cookie } : {}),
			},
			body: JSON.stringify(body),
		})
	);
}

/** One password sign-in from address `n`; answers the status. */
async function signIn(password: string, n: number, email = ACCOUNT, cookie?: string): Promise<number> {
	return (await post("/sign-in/email", { email, password }, n, cookie)).status;
}

/** The signed-in-here cookie a response sets, as a request's cookie header; null when it sets none. */
function signedInHereCookie(res: Response): string | null {
	for (const line of res.headers.getSetCookie()) {
		const pair = line.split(";")[0];
		if (/signed_in_here=/.test(pair)) return pair;
	}
	return null;
}

/** Sign in with the right password from address `n` and keep the browser's signed-in-here cookie. */
async function browserThatSignedIn(n: number, email = ACCOUNT): Promise<string> {
	const res = await post("/sign-in/email", { email, password: RIGHT }, n);
	expect(res.status).toBe(200);
	const cookie = signedInHereCookie(res);
	expect(cookie, "a right password leaves the signed-in-here cookie").toBeTruthy();
	return cookie as string;
}

/** Send a new sign-in code to `email` and read it back from the verification table. */
async function newCode(email = ACCOUNT): Promise<string> {
	await getAuth().api.sendVerificationOTP({ body: { email, type: "sign-in" } });
	const [row] = await getDb()
		.select({ value: verification.value })
		.from(verification)
		.where(eq(verification.identifier, `sign-in-otp-${email}`))
		.orderBy(desc(verification.createdAt))
		.limit(1);
	return row.value.slice(0, 6);
}

/** A code that isn't `code`. */
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

beforeEach(async () => {
	await cleanupTestData();
	await getDb().delete(rateLimit);
	await getAuth().api.signUpEmail({ body: { email: ACCOUNT, password: RIGHT, name: "Owner" } });
});
afterAll(async () => {
	await cleanupTestData();
	await getDb().delete(rateLimit);
});

describe.sequential("wrong passwords for one account", () => {
	it("from one address pause that address after its limit, and the right password with it", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 20; i++) statuses.push(await signIn(`wrong-password-${i}`, 1));
		expect(statuses.slice(0, TRIES_PER_ADDRESS_MAX).every((s) => s === 401)).toBe(true);
		expect(statuses.slice(TRIES_PER_ADDRESS_MAX).every((s) => s === 429)).toBe(true);
		expect(await signIn(RIGHT, 1)).toBe(429);
	});

	it("from one address that has hit its limit do not stop the owner signing in from another", async () => {
		for (let i = 0; i < 100; i++) await signIn(`wrong-password-${i}`, 1);
		expect(await signIn(RIGHT, 2)).toBe(200);
	});

	it("from 100 addresses stop at the account's ceiling, with the code the sign-in page reads", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 100; i++) statuses.push(await signIn(`wrong-password-${i}`, i));
		expect(statuses.slice(0, TRIES_PER_ACCOUNT_MAX).every((s) => s === 401)).toBe(true);
		expect(statuses.slice(TRIES_PER_ACCOUNT_MAX).every((s) => s === 429)).toBe(true);
		const refused = await post("/sign-in/email", { email: ACCOUNT, password: RIGHT }, 200);
		expect(refused.status).toBe(429);
		expect((await refused.json()).code).toBe(PASSWORD_TRIES_CODE);
	});

	it("sent at the same moment let no more through than each limit", async () => {
		const spread = await Promise.all(Array.from({ length: 60 }, (_, i) => signIn("wrong-password", i)));
		expect(spread.filter((s) => s !== 429)).toHaveLength(TRIES_PER_ACCOUNT_MAX);
		await getDb().delete(rateLimit);
		const one = await Promise.all(Array.from({ length: 20 }, () => signIn("wrong-password", 7)));
		expect(one.filter((s) => s !== 429)).toHaveLength(TRIES_PER_ADDRESS_MAX);
	});

	it("stop counting for an address when its window ends", async () => {
		for (let i = 0; i < TRIES_PER_ADDRESS_MAX; i++) await signIn("wrong-password", 1);
		expect(await signIn(RIGHT, 1)).toBe(429);
		await getDb()
			.update(rateLimit)
			.set({ lastRequest: sql`${rateLimit.lastRequest} - ${TRIES_PER_ADDRESS_WINDOW_MS}` })
			.where(eq(rateLimit.key, tryKey("password", ACCOUNT, "198.51.0.1")));
		expect(await signIn(RIGHT, 1)).toBe(200);
	});

	it("are forgotten once the right one signs in, and do not count against another account", async () => {
		for (let i = 0; i < TRIES_PER_ADDRESS_MAX - 1; i++) await signIn("wrong-password", 1);
		expect(await signIn(RIGHT, 1)).toBe(200);
		for (let i = 0; i < TRIES_PER_ADDRESS_MAX - 1; i++) expect(await signIn("wrong-password", 1)).toBe(401);
		expect(await signIn(RIGHT, 1)).toBe(200);

		for (let i = 0; i < 40; i++) await signIn("wrong-password", i, "other@example.org");
		expect(await signIn(RIGHT, 1)).toBe(200);
	});
});

describe.sequential("wrong sign-in codes for one account", () => {
	it("stop at the account's ceiling across new codes and addresses, and the right code is refused after", async () => {
		const statuses: number[] = [];
		let code = await newCode();
		for (let i = 0; i < TRIES_PER_ACCOUNT_MAX + 1; i++) {
			// A new code every third wrong one, before Better Auth's own three tries on a code run out.
			if (i % 3 === 0) code = await newCode();
			statuses.push((await post("/sign-in/email-otp", { email: ACCOUNT, otp: wrong(code) }, i)).status);
		}
		expect(statuses.slice(0, TRIES_PER_ACCOUNT_MAX).every((s) => s !== 429 && s !== 200)).toBe(true);
		expect(statuses[TRIES_PER_ACCOUNT_MAX]).toBe(429);
		const refused = await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 500);
		expect(refused.status).toBe(429);
		expect((await refused.json()).code).toBe(CODE_TRIES_CODE);
	});

	it("from one address pause that address but not the owner's", async () => {
		for (let i = 0; i < 20; i++) {
			const code = await newCode();
			await post("/sign-in/email-otp", { email: ACCOUNT, otp: wrong(code) }, 1);
		}
		expect((await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 1)).status).toBe(429);
		expect((await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 2)).status).toBe(200);
	});

	it("count on the verify-email and reset-password routes too", async () => {
		const bodies: Record<string, object> = {
			"/email-otp/verify-email": { email: ACCOUNT, otp: "000000" },
			"/email-otp/reset-password": { email: ACCOUNT, otp: "000000", password: "a-new-password-1234" },
		};
		for (const [path, body] of Object.entries(bodies)) {
			await getDb().delete(rateLimit);
			const statuses: number[] = [];
			for (let i = 0; i < TRIES_PER_ADDRESS_MAX + 1; i++) statuses.push((await post(path, body, 1)).status);
			expect(statuses[TRIES_PER_ADDRESS_MAX], path).toBe(429);
		}
	});

	it("and wrong passwords draw on separate counters", async () => {
		for (let i = 0; i < TRIES_PER_ACCOUNT_MAX; i++) await signIn("wrong-password", i);
		expect((await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 1)).status).toBe(200);
	});
});

describe.sequential("a browser that signed in to the account before", () => {
	it("signs in with the right password once strangers fill the ceiling; strangers stay refused", async () => {
		const owners = await browserThatSignedIn(1);
		for (let i = 0; i < 100; i++) await signIn(`wrong-password-${i}`, 10 + i);
		expect(await signIn(RIGHT, 300)).toBe(429);
		// From an address the owner hasn't used: the browser is what is recognised, not the address.
		expect(await signIn(RIGHT, 301, ACCOUNT, owners)).toBe(200);
		// The owner's sign-in does not hand strangers a fresh ceiling.
		expect(await signIn(RIGHT, 302)).toBe(429);
		expect(await signIn("wrong-password", 303)).toBe(429);
	});

	it("still signs in with the right code after strangers fill the account's code ceiling", async () => {
		const first = await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 1);
		expect(first.status).toBe(200);
		const owners = signedInHereCookie(first);
		expect(owners, "a right code leaves the signed-in-here cookie").toBeTruthy();
		let code = await newCode();
		for (let i = 0; i < TRIES_PER_ACCOUNT_MAX + 1; i++) {
			if (i % 3 === 0) code = await newCode();
			await post("/sign-in/email-otp", { email: ACCOUNT, otp: wrong(code) }, 10 + i);
		}
		expect((await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 300)).status).toBe(429);
		const ownerTry = await post("/sign-in/email-otp", { email: ACCOUNT, otp: await newCode() }, 301, owners as string);
		expect(ownerTry.status).toBe(200);
	});

	it("is still held by its own address's limit", async () => {
		const owners = await browserThatSignedIn(1);
		for (let i = 0; i < TRIES_PER_ADDRESS_MAX; i++) expect(await signIn("wrong-password", 2, ACCOUNT, owners)).toBe(401);
		expect(await signIn(RIGHT, 2, ACCOUNT, owners)).toBe(429);
	});

	it("only for that account, and not with an altered cookie", async () => {
		await getAuth().api.signUpEmail({ body: { email: "other@example.org", password: RIGHT, name: "Other" } });
		const others = await browserThatSignedIn(1, "other@example.org");
		const owners = await browserThatSignedIn(2);
		const at = owners.indexOf("=") + 1;
		const altered = `${owners.slice(0, at)}${owners[at] === "A" ? "B" : "A"}${owners.slice(at + 1)}`;
		for (let i = 0; i < 100; i++) await signIn(`wrong-password-${i}`, 10 + i);
		expect(await signIn(RIGHT, 300, ACCOUNT, others)).toBe(429);
		expect(await signIn(RIGHT, 301, ACCOUNT, altered)).toBe(429);
		expect(await signIn(RIGHT, 302, ACCOUNT, owners)).toBe(200);
	});

	it("is forgotten once the account's password changes", async () => {
		const owners = await browserThatSignedIn(1);
		const NEW = "a-changed-password-1234";
		const ctx = await getAuth().$context;
		const found = await ctx.internalAdapter.findUserByEmail(ACCOUNT);
		if (!found) throw new Error("the account signed up in beforeEach is missing");
		await ctx.internalAdapter.updatePassword(found.user.id, await ctx.password.hash(NEW));
		for (let i = 0; i < 100; i++) await signIn(`wrong-password-${i}`, 10 + i);
		expect(await signIn(NEW, 301, ACCOUNT, owners)).toBe(429);
	});
});
