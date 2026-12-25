import { createHmac } from "node:crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";

// The first password account on a self-host with no mailer must carry the stack's setup code, so whoever
// reaches the stack before its operator cannot take the first account (and the admin grant that follows a
// listed address).
const cfg: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));

let rows: { id: string }[] = [];
vi.mock("$lib/chat/server/db/client", () => {
	const user = { id: "id", createdAt: "created_at" };
	const query = { from: () => query, where: () => query, limit: async () => rows };
	return { schema: { user }, getDb: () => ({ select: () => query, delete: () => ({ where: async () => {} }) }) };
});

const { refuseClosedSignUp } = await import("./selfHostSignUp");

const secret = "setup-code-spec-secret";
// The code deploy/first-sign-up-code.sh prints for this secret, worked out here independently of the app.
const expected = createHmac("sha256", secret).update("alpha-first-sign-up").digest("hex").slice(0, 12);
const withCode = (code?: string) => ({
	path: "/sign-up/email",
	headers: new Headers(code === undefined ? {} : { "x-alpha-setup-code": code }),
});

beforeEach(() => {
	for (const k of Object.keys(cfg)) delete cfg[k];
	cfg.ALPHA_EDITION = "selfhost";
	cfg.BETTER_AUTH_SECRET = secret;
	rows = [];
});

describe("the first password account on a mailless self-host needs the setup code", () => {
	it("refuses the first sign-up that sends no setup code", async () => {
		await expect(refuseClosedSignUp(withCode())).rejects.toMatchObject({
			statusCode: 403,
			body: { code: "SETUP_CODE_REQUIRED" },
		});
	});

	it("refuses the first sign-up that sends a wrong setup code", async () => {
		await expect(refuseClosedSignUp(withCode("000000000000"))).rejects.toMatchObject({
			statusCode: 403,
			body: { code: "SETUP_CODE_REQUIRED" },
		});
	});

	it("lets the first sign-up through with the code the setup script prints, in any case or spacing", async () => {
		await expect(refuseClosedSignUp(withCode(expected))).resolves.toBeUndefined();
		await expect(refuseClosedSignUp(withCode(` ${expected.toUpperCase()} `))).resolves.toBeUndefined();
	});

	it("asks no code when ALPHA_OPEN_SIGNUP=true or a mailer sends sign-in codes", async () => {
		cfg.ALPHA_OPEN_SIGNUP = "true";
		await expect(refuseClosedSignUp(withCode())).resolves.toBeUndefined();
		delete cfg.ALPHA_OPEN_SIGNUP;
		cfg.SMTP_URL = "smtp://mailpit:1025";
		await expect(refuseClosedSignUp(withCode())).resolves.toBeUndefined();
	});
});
