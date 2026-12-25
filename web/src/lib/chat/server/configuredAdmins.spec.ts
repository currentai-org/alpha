import { describe, it, expect, vi, beforeEach } from "vitest";

// Admin at sign-in: ALPHA_ADMIN_EMAILS adds it for a proven address, the organisation's claim adds or removes
// it, and a listed address stays admin whatever the claim says.
const cfg: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
let selfHost = true;
vi.mock("$lib/chat/server/edition", () => ({ selfHostEdition: () => selfHost }));
let limited = false;
vi.mock("$lib/chat/server/selfHostSignUp", () => ({ signUpLimited: () => limited }));
vi.mock("$lib/chat/server/orgOidc", () => ({ ORG_OIDC_PROVIDER_ID: "org-oidc" }));

// The rows the hook reads (the user, its password account, the account that signed in first) and the role it writes.
let userRows: { email: string; emailVerified: boolean; role: string | null }[] = [];
let passwordRows: { id: string }[] = [];
let firstRows: { userId: string | null }[] = [];
const written: unknown[] = [];
vi.mock("$lib/chat/server/db/client", () => {
	const user = { id: "id", email: "email", emailVerified: "email_verified", role: "role", createdAt: "created_at" };
	const account = { id: "id", userId: "user_id", providerId: "provider_id" };
	const firstSignIn = { userId: "user_id" };
	return {
		schema: { user, account, firstSignIn },
		getDb: () => ({
			select: () => {
				let table: unknown;
				const q = {
					from: (t: unknown) => ((table = t), q),
					where: () => q,
					limit: async () => (table === firstSignIn ? firstRows : table === account ? passwordRows : userRows),
				};
				return q;
			},
			execute: async () => [],
			update: () => ({ set: (v: unknown) => ({ where: async () => void written.push(v) }) }),
		}),
	};
});

const { configuredAdminEmails, nextRole, signInAdmin, grantsConfiguredAdmin, applySignInAdmin, resetFirstSignedInForTest } =
	await import(
	"./configuredAdmins"
);

beforeEach(() => {
	for (const k of Object.keys(cfg)) delete cfg[k];
	selfHost = true;
	limited = false;
	userRows = [];
	passwordRows = [];
	firstRows = [{ userId: "u1" }];
	resetFirstSignedInForTest();
	written.length = 0;
});

describe("configuredAdminEmails", () => {
	it("reads a comma- or space-separated list, case ignored, and nothing when unset", () => {
		expect([...configuredAdminEmails(" Ops@Example.org, b@example.org  c@example.org,")]).toEqual([
			"ops@example.org",
			"b@example.org",
			"c@example.org",
		]);
		expect(configuredAdminEmails(undefined).size).toBe(0);
	});
});

describe("nextRole", () => {
	it("adds admin beside any staff role, removes only admin, and reports no change when none is needed", () => {
		expect(nextRole(null, "admin")).toBe("admin");
		expect(nextRole("user", "admin")).toBe("admin");
		expect(nextRole("editor", "admin")).toBe("editor,admin");
		expect(nextRole("editor, admin", "admin")).toBeUndefined();
		expect(nextRole("editor,admin", "not-admin")).toBe("editor");
		expect(nextRole("admin", "not-admin")).toBeNull();
		expect(nextRole("editor", "not-admin")).toBeUndefined();
		expect(nextRole("admin", "unchanged")).toBeUndefined();
	});
});

describe("signInAdmin: the address list wins over the claim", () => {
	it.each([
		[true, "member", "admin"],
		[true, undefined, "admin"],
		[false, "admin", "admin"],
		[false, "member", "not-admin"],
		[false, undefined, "unchanged"],
	] as const)("listed %s, claim %s -> %s", (listed, claim, want) => {
		expect(signInAdmin(listed, claim)).toBe(want);
	});
});

describe("grantsConfiguredAdmin: a listed address counts only when it is the account's own", () => {
	const listed = new Set(["ops@example.org"]);
	it.each([
		["verified and listed", { email: "OPS@example.org", emailVerified: true, firstPasswordAccount: false }, true],
		["the first password account of a closed mailless stack", { email: "ops@example.org", emailVerified: false, firstPasswordAccount: true }, true],
		["unverified on an open stack", { email: "ops@example.org", emailVerified: false, firstPasswordAccount: false }, false],
		["verified but not listed", { email: "other@example.org", emailVerified: true, firstPasswordAccount: false }, false],
	])("%s -> %s", (_name, input, want) => {
		expect(grantsConfiguredAdmin({ listed, ...input })).toBe(want);
	});
});

describe("applySignInAdmin at sign-in", () => {
	it("makes the listed first password account of a closed mailless self-host an admin", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		limited = true;
		userRows = [{ email: "ops@example.org", emailVerified: false, role: null }];
		passwordRows = [{ id: "acc" }];
		await expect(applySignInAdmin("u1", undefined)).resolves.toBe("granted");
		expect(written).toEqual([{ role: "admin" }]);
	});

	it("grants nothing to an unverified listed address when another account signed in first, sign-up closed", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		limited = true;
		firstRows = [{ userId: "first" }];
		userRows = [{ email: "ops@example.org", emailVerified: false, role: null }];
		passwordRows = [{ id: "acc" }];
		await expect(applySignInAdmin("u1", undefined)).resolves.toBeNull();
		expect(written).toEqual([]);
	});

	it("grants nothing to an unverified listed address once the account that signed in first was deleted", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		limited = true;
		firstRows = [{ userId: null }];
		userRows = [{ email: "ops@example.org", emailVerified: false, role: null }];
		passwordRows = [{ id: "acc" }];
		await expect(applySignInAdmin("u1", undefined)).resolves.toBeNull();
		expect(written).toEqual([]);
	});

	it("grants nothing to an unverified address while password sign-up is open", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		limited = false;
		userRows = [{ email: "ops@example.org", emailVerified: false, role: null }];
		passwordRows = [{ id: "acc" }];
		await expect(applySignInAdmin("u1", undefined)).resolves.toBeNull();
		expect(written).toEqual([]);
	});

	it("leaves a hosted deployment's address list alone, and writes nothing for an account already admin", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		userRows = [{ email: "ops@example.org", emailVerified: true, role: "admin" }];
		await expect(applySignInAdmin("u1", undefined)).resolves.toBeNull();
		selfHost = false;
		userRows = [{ email: "ops@example.org", emailVerified: true, role: null }];
		await expect(applySignInAdmin("u1", undefined)).resolves.toBeNull();
		expect(written).toEqual([]);
	});

	it("follows the claim: admin while it carries the value, demoted at the sign-in after it stops", async () => {
		userRows = [{ email: "member@example.org", emailVerified: true, role: null }];
		await expect(applySignInAdmin("u1", "admin")).resolves.toBe("granted");
		userRows = [{ email: "member@example.org", emailVerified: true, role: "editor,admin" }];
		await expect(applySignInAdmin("u1", "member")).resolves.toBe("removed");
		expect(written).toEqual([{ role: "admin" }, { role: "editor" }]);
	});

	it("keeps an address on ALPHA_ADMIN_EMAILS admin when the claim says member", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		userRows = [{ email: "ops@example.org", emailVerified: true, role: "admin" }];
		await expect(applySignInAdmin("u1", "member")).resolves.toBeNull();
		expect(written).toEqual([]);
	});
});
