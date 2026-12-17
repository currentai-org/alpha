/**
 * ALPHA_ADMIN_EMAILS on a self-host with no mailer, through the app's own Better Auth instance and real
 * Postgres: nobody checks a typed address there, so a listed address makes an admin only of the first
 * account to sign up.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const settings = vi.hoisted((): Record<string, string | undefined> => ({
	ALPHA_EDITION: "selfhost",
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
// Better Auth's SvelteKit plugin writes the session cookie to the request in scope; a direct call has none.
vi.mock("$app/server", () => ({
	getRequestEvent: () => ({
		request: new Request("http://localhost:3000/chat/api/auth/sign-in/email"),
		cookies: { set: () => {} },
	}),
}));

import { getAuth } from "./betterAuth";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { ORG_OIDC_PROVIDER_ID } from "$lib/chat/server/orgOidc";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";
import { resetFirstSignedInForTest } from "./configuredAdmins";
import { firstSignUpCode } from "./selfHostSignUp";

const FIRST = "first@example.org";
const SECOND = "second@example.org";
const password = "test-only-password-1234";

async function signUp(email: string) {
	const auth = getAuth();
	// The first account on a mailless self-host carries the setup code, as the sign-in page sends it.
	const headers = new Headers({ "x-alpha-setup-code": firstSignUpCode() });
	await auth.api.signUpEmail({ body: { email, password, name: email }, headers });
}
async function signIn(email: string) {
	const auth = getAuth();
	await auth.api.signInEmail({ body: { email, password } });
}
async function roleOf(email: string) {
	const [row] = await getDb()
		.select({ role: schema.user.role })
		.from(schema.user)
		.where(eq(schema.user.email, email));
	return row?.role ?? null;
}

describe.sequential("a listed address on a self-host with no mailer", () => {
	beforeEach(async () => {
		await cleanupTestData();
		resetFirstSignedInForTest();
		settings.ALPHA_ADMIN_EMAILS = `${FIRST}, ${SECOND}`;
		settings.ALPHA_OPEN_SIGNUP = "";
	});
	afterAll(cleanupTestData);

	it("makes the first account on a fresh stack an admin", async () => {
		await signUp(FIRST);
		expect(await roleOf(FIRST)).toBe("admin");
	});

	it("leaves a second listed account an ordinary member after open sign-up is closed again", async () => {
		await signUp(FIRST);
		settings.ALPHA_OPEN_SIGNUP = "true";
		await signUp(SECOND);
		expect(await roleOf(SECOND)).not.toBe("admin");

		settings.ALPHA_OPEN_SIGNUP = "";
		await signIn(SECOND);
		expect(await roleOf(SECOND)).not.toBe("admin");
		await signIn(FIRST);
		expect(await roleOf(FIRST)).toBe("admin");
	});

	it("leaves a second listed account an ordinary member after the first account is deleted", async () => {
		await signUp(FIRST);
		settings.ALPHA_OPEN_SIGNUP = "true";
		await signUp(SECOND);
		settings.ALPHA_OPEN_SIGNUP = "";
		await getDb().delete(schema.user).where(eq(schema.user.email, FIRST));
		resetFirstSignedInForTest();

		await signIn(SECOND);
		expect(await roleOf(SECOND)).not.toBe("admin");
	});

	it("counts an operator whose first sign-in was through the organisation's login as the first account", async () => {
		const long = new Date("2025-01-01T00:00:00Z");
		await getDb().insert(schema.user).values({
			id: "operator",
			name: "Operator",
			email: "operator@example.org",
			emailVerified: true,
			createdAt: long,
			updatedAt: long,
		});
		await getDb().insert(schema.account).values({
			id: "operator-login",
			accountId: "sub-operator",
			providerId: ORG_OIDC_PROVIDER_ID,
			userId: "operator",
			createdAt: long,
			updatedAt: long,
		});
		// The session an organisation sign-in creates, through the same hooks a real one runs.
		await (await getAuth().$context).internalAdapter.createSession("operator");

		settings.ALPHA_OPEN_SIGNUP = "true";
		await signUp(SECOND);
		settings.ALPHA_OPEN_SIGNUP = "";
		await signIn(SECOND);
		expect(await roleOf(SECOND)).not.toBe("admin");
	});

	it("does not count people an Open WebUI import brought in with older dates as the first account", async () => {
		settings.ALPHA_ADMIN_EMAILS = "";
		await signUp(FIRST);
		expect(await roleOf(FIRST)).not.toBe("admin");
		const long = new Date("2024-01-01T00:00:00Z");
		// As importer.ts writes them: one with no sign-in method, one linked to the organisation's login.
		await getDb().insert(schema.user).values([
			{ id: "imported-1", name: "One", email: "one@example.org", emailVerified: false, createdAt: long, updatedAt: long },
			{ id: "imported-2", name: "Two", email: "two@example.org", emailVerified: false, createdAt: long, updatedAt: long },
		]);
		await getDb().insert(schema.account).values({
			id: "imported-2-login",
			accountId: "sub-2",
			providerId: ORG_OIDC_PROVIDER_ID,
			userId: "imported-2",
			createdAt: long,
			updatedAt: long,
		});

		settings.ALPHA_ADMIN_EMAILS = FIRST;
		await signIn(FIRST);
		expect(await roleOf(FIRST)).toBe("admin");
	});
});
