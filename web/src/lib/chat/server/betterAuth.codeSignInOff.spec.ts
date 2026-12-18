/**
 * A self-host with no mailer signs in with email and password and refuses every sign-in code route, a code
 * already stored included. Once it has a mailer the code routes answer again. The app's own auth handler and
 * real Postgres; addresses are on example.org, which the mailer never sends to.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq } from "drizzle-orm";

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
// A deployed server, not local dev (which keeps the code routes and logs the code).
vi.mock("$app/env", () => ({ dev: false, building: false, browser: false, version: "test" }));
// Better Auth's SvelteKit plugin writes the session cookie to the request in scope.
vi.mock("$app/server", () => ({
	getRequestEvent: () => ({
		request: new Request("http://localhost:5173/chat/api/auth/sign-in/email-otp"),
		cookies: { set: () => {} },
	}),
}));
// Nothing leaves the test: a send that reached the transport would fail loudly.
vi.mock("nodemailer", () => ({
	default: {
		createTransport: () => ({
			sendMail: () => {
				throw new Error("nodemailer must not send from this spec");
			},
		}),
	},
}));

import { getAuth } from "./betterAuth";
import { AUTH_BASE_PATH } from "$lib/chat/paths";
import { getDb } from "$lib/chat/server/db/client";
import { rateLimit, verification } from "$lib/chat/server/db/schema";
import { CODE_SIGN_IN_OFF_CODE } from "$lib/chat/passwordTries";
import { cleanupTestData } from "$lib/chat/server/api/__tests__/testHelpers";

const ACCOUNT = "owner@example.org";
const SMTP = "smtp://mail.invalid:1025";

async function post(path: string, body: object): Promise<{ status: number; code: unknown }> {
	const res = await getAuth().handler(
		new Request(`http://localhost:5173${AUTH_BASE_PATH}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: "http://localhost:5173", "x-forwarded-for": "198.51.100.7" },
			body: JSON.stringify(body),
		})
	);
	const text = await res.text();
	let code: unknown;
	try {
		code = (JSON.parse(text) as { code?: unknown } | null)?.code;
	} catch {
		code = undefined;
	}
	return { status: res.status, code };
}

/** The sign-in code stored for ACCOUNT, if any. */
async function storedCode(): Promise<string | undefined> {
	const [row] = await getDb()
		.select({ value: verification.value })
		.from(verification)
		.where(eq(verification.identifier, `sign-in-otp-${ACCOUNT}`))
		.orderBy(desc(verification.createdAt))
		.limit(1);
	return row?.value.slice(0, 6);
}

const SEND = { email: ACCOUNT, type: "sign-in" };

beforeEach(async () => {
	settings.SMTP_URL = "";
	await cleanupTestData();
	await getDb().delete(rateLimit);
});
afterAll(async () => {
	settings.SMTP_URL = "";
	await cleanupTestData();
	await getDb().delete(rateLimit);
});

describe.sequential("sign-in codes on a self-host", () => {
	it("with no mailer: sending a code is refused and stores none", async () => {
		const sent = await post("/email-otp/send-verification-otp", SEND);
		expect(sent).toEqual({ status: 403, code: CODE_SIGN_IN_OFF_CODE });
		expect(await storedCode()).toBeUndefined();
	});

	it("with no mailer: signing in with a stored code is refused", async () => {
		settings.SMTP_URL = SMTP;
		expect((await post("/email-otp/send-verification-otp", SEND)).status).toBe(200);
		const code = await storedCode();
		expect(code).toMatch(/^\d{6}$/);

		settings.SMTP_URL = "";
		const signIn = await post("/sign-in/email-otp", { email: ACCOUNT, otp: code });
		expect(signIn).toEqual({ status: 403, code: CODE_SIGN_IN_OFF_CODE });
	});

	it("with no mailer: every other route the email-OTP plugin mounts is refused", async () => {
		const routes: Record<string, object> = {
			"/email-otp/check-verification-otp": { email: ACCOUNT, otp: "000000", type: "sign-in" },
			"/email-otp/verify-email": { email: ACCOUNT, otp: "000000" },
			"/email-otp/request-password-reset": { email: ACCOUNT },
			"/forget-password/email-otp": { email: ACCOUNT },
			"/email-otp/reset-password": { email: ACCOUNT, otp: "000000", password: "a-new-password-1234" },
			"/email-otp/request-email-change": { newEmail: "new@example.org" },
			"/email-otp/change-email": { newEmail: "new@example.org", otp: "000000" },
		};
		for (const [path, body] of Object.entries(routes)) {
			expect(await post(path, body), path).toEqual({ status: 403, code: CODE_SIGN_IN_OFF_CODE });
		}
	});

	it("with no mailer: email-and-password sign-up still answers", async () => {
		const up = await post("/sign-up/email", { email: ACCOUNT, password: "the-right-password-1234", name: "Owner" });
		expect(up.status).toBe(200);
	});

	it("with SMTP_URL set: sending a code and signing in with it are not refused", async () => {
		settings.SMTP_URL = SMTP;
		const sent = await post("/email-otp/send-verification-otp", SEND);
		expect(sent.code).not.toBe(CODE_SIGN_IN_OFF_CODE);
		expect(sent.status).toBe(200);
		const code = await storedCode();
		expect(code).toMatch(/^\d{6}$/);
		const signIn = await post("/sign-in/email-otp", { email: ACCOUNT, otp: code });
		expect(signIn.code).not.toBe(CODE_SIGN_IN_OFF_CODE);
		expect(signIn.status).toBe(200);
	});
});
