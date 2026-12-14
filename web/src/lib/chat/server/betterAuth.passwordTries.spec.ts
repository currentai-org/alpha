/**
 * An account takes a fixed number of wrong passwords, then password sign-in pauses for it until the
 * window ends, whatever address the tries come from. The app's own auth handler and real Postgres.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";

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
import { rateLimit } from "$lib/chat/server/db/schema";
import { PASSWORD_TRIES_MAX, PASSWORD_TRIES_WINDOW_MS, passwordTryKey } from "$lib/chat/server/db/passwordTryRate";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";

const ACCOUNT = "owner@example.org";
const RIGHT = "the-right-password-1234";

/** One sign-in through the handler, from an address of its own; answers the status. */
async function signIn(password: string, n: number, email = ACCOUNT): Promise<number> {
	const res = await getAuth().handler(
		new Request(`http://localhost:5173${AUTH_BASE_PATH}/sign-in/email`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "http://localhost:5173",
				"x-forwarded-for": `198.51.100.${n}`,
			},
			body: JSON.stringify({ email, password }),
		})
	);
	return res.status;
}

describe.sequential("wrong passwords for one account", () => {
	beforeEach(async () => {
		await cleanupTestData();
		await getDb().delete(rateLimit);
		await getAuth().api.signUpEmail({ body: { email: ACCOUNT, password: RIGHT, name: "Owner" } });
	});
	afterAll(async () => {
		await cleanupTestData();
		await getDb().delete(rateLimit);
	});

	it("are refused past the limit when all 100 come from different addresses, and so is the right one", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 100; i++) statuses.push(await signIn(`wrong-password-${i}`, i));
		expect(statuses.slice(0, PASSWORD_TRIES_MAX).every((s) => s === 401)).toBe(true);
		expect(statuses.slice(PASSWORD_TRIES_MAX).every((s) => s === 429)).toBe(true);
		expect(await signIn(RIGHT, 200)).toBe(429);
	});

	it("stop counting when the window ends, and refused tries do not move its end", async () => {
		const started = Date.now();
		for (let i = 0; i < PASSWORD_TRIES_MAX; i++) await signIn("wrong-password", i);
		const read = () => getDb().select().from(rateLimit).where(eq(rateLimit.key, passwordTryKey(ACCOUNT)));
		const [before] = await read();
		expect(before.lastRequest).toBeLessThanOrEqual(Date.now() + PASSWORD_TRIES_WINDOW_MS);
		expect(before.lastRequest).toBeGreaterThanOrEqual(started + PASSWORD_TRIES_WINDOW_MS);
		expect(await signIn(RIGHT, 50)).toBe(429);
		expect((await read())[0].lastRequest).toBe(before.lastRequest);

		// The window passes.
		await getDb()
			.update(rateLimit)
			.set({ lastRequest: sql`${rateLimit.lastRequest} - ${PASSWORD_TRIES_WINDOW_MS}` })
			.where(eq(rateLimit.key, passwordTryKey(ACCOUNT)));
		expect(await signIn(RIGHT, 51)).toBe(200);
	});

	it("sent at the same moment let no more through than the limit", async () => {
		const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => signIn("wrong-password", i)));
		expect(statuses.filter((s) => s !== 429)).toHaveLength(PASSWORD_TRIES_MAX);
	});

	it("are forgotten once the right one signs in, and do not count against another account", async () => {
		for (let i = 0; i < PASSWORD_TRIES_MAX - 1; i++) await signIn("wrong-password", i);
		expect(await signIn(RIGHT, 60)).toBe(200);
		expect(await signIn("wrong-password", 61)).toBe(401);
		expect(await signIn(RIGHT, 62)).toBe(200);

		for (let i = 0; i <= PASSWORD_TRIES_MAX; i++) await signIn("wrong-password", i, "other@example.org");
		expect(await signIn("wrong-password", 63, "other@example.org")).toBe(429);
		expect(await signIn(RIGHT, 64)).toBe(200);
	});
});
