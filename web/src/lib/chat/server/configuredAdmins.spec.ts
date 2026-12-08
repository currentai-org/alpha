import { describe, it, expect, vi, beforeEach } from "vitest";

// ALPHA_ADMIN_EMAILS: a self-host's listed account gets admin as it signs in, only when the address is its own.
const cfg: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
let selfHost = true;
vi.mock("$lib/chat/server/edition", () => ({ selfHostEdition: () => selfHost }));
let limited = false;
vi.mock("$lib/chat/server/selfHostSignUp", () => ({ signUpLimited: () => limited }));

// The rows the hook reads (the user, then its password account) and the role it writes.
let userRows: { email: string; emailVerified: boolean; role: string | null }[] = [];
let passwordRows: { id: string }[] = [];
const written: unknown[] = [];
vi.mock("$lib/chat/server/db/client", () => {
	const user = { id: "id", email: "email", emailVerified: "email_verified", role: "role" };
	const account = { id: "id", userId: "user_id", providerId: "provider_id" };
	return {
		schema: { user, account },
		getDb: () => ({
			select: () => {
				let table: unknown;
				const q = {
					from: (t: unknown) => ((table = t), q),
					where: () => q,
					limit: async () => (table === account ? passwordRows : userRows),
				};
				return q;
			},
			update: () => ({ set: (v: unknown) => ({ where: async () => void written.push(v) }) }),
		}),
	};
});

const { configuredAdminEmails, withAdminRole, grantsConfiguredAdmin, grantConfiguredAdmin } = await import(
	"./configuredAdmins"
);

beforeEach(() => {
	for (const k of Object.keys(cfg)) delete cfg[k];
	selfHost = true;
	limited = false;
	userRows = [];
	passwordRows = [];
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

describe("withAdminRole", () => {
	it("adds admin to whatever staff role is stored, and reports nothing to do when admin is there", () => {
		expect(withAdminRole(null)).toBe("admin");
		expect(withAdminRole("user")).toBe("admin");
		expect(withAdminRole("editor")).toBe("editor,admin");
		expect(withAdminRole("editor, admin")).toBeNull();
	});
});

describe("grantsConfiguredAdmin: a listed address counts only when it is the account's own", () => {
	const listed = new Set(["ops@example.org"]);
	it.each([
		["verified and listed", { email: "OPS@example.org", emailVerified: true, onlyPasswordAccount: false }, true],
		["the password account of a closed mailless stack", { email: "ops@example.org", emailVerified: false, onlyPasswordAccount: true }, true],
		["unverified on an open stack", { email: "ops@example.org", emailVerified: false, onlyPasswordAccount: false }, false],
		["verified but not listed", { email: "other@example.org", emailVerified: true, onlyPasswordAccount: false }, false],
	])("%s -> %s", (_name, input, want) => {
		expect(grantsConfiguredAdmin({ listed, ...input })).toBe(want);
	});
});

describe("grantConfiguredAdmin at sign-in", () => {
	it("makes the listed password account of a closed mailless self-host an admin", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		limited = true;
		userRows = [{ email: "ops@example.org", emailVerified: false, role: null }];
		passwordRows = [{ id: "acc" }];
		await expect(grantConfiguredAdmin("u1")).resolves.toBe(true);
		expect(written).toEqual([{ role: "admin" }]);
	});

	it("grants nothing to an unverified address while password sign-up is open", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		limited = false;
		userRows = [{ email: "ops@example.org", emailVerified: false, role: null }];
		passwordRows = [{ id: "acc" }];
		await expect(grantConfiguredAdmin("u1")).resolves.toBe(false);
		expect(written).toEqual([]);
	});

	it("leaves a hosted deployment alone, and writes nothing for an account that is already admin", async () => {
		cfg.ALPHA_ADMIN_EMAILS = "ops@example.org";
		userRows = [{ email: "ops@example.org", emailVerified: true, role: "admin" }];
		await expect(grantConfiguredAdmin("u1")).resolves.toBe(false);
		selfHost = false;
		userRows = [{ email: "ops@example.org", emailVerified: true, role: null }];
		await expect(grantConfiguredAdmin("u1")).resolves.toBe(false);
		expect(written).toEqual([]);
	});
});
