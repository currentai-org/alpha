/**
 * Wrong passwords and wrong sign-in codes for one account: one address gets a few a window, every address
 * together gets a ceiling an hour, and one address can't use up the ceiling for the others. A new code does
 * not start the count again. The app's own auth handler and real Postgres.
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

async function post(path: string, body: object, n: number): Promise<Response> {
	return getAuth().handler(
		new Request(`http://localhost:5173${AUTH_BASE_PATH}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "http://localhost:5173",
				"x-forwarded-for": `198.51.${Math.floor(n / 250)}.${n % 250}`,
			},
			body: JSON.stringify(body),
		})
	);
}

/** One password sign-in from address `n`; answers the status. */
async function signIn(password: string, n: number, email = ACCOUNT): Promise<number> {
	return (await post("/sign-in/email", { email, password }, n)).status;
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
