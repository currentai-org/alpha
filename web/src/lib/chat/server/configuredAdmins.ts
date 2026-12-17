// Who is an admin on a self-hosted Alpha, from config instead of SQL. Two settings feed it, both applied
// as a person signs in:
//
// * ALPHA_ADMIN_EMAILS lists addresses (comma- or space-separated, case ignored). A listed account gets
//   the admin role, so the operator names themselves in .env, signs in, and has /admin. The list only
//   adds: taking an address off it removes nothing.
// * The organisation's login can carry a claim that decides admin (orgRoleMapping in orgOidc.ts). Each
//   sign-in through it sets admin from the claim, adding it when the claim carries an admin value and
//   removing it when it does not, so leaving the group demotes at the next sign-in. A sign-in by any
//   other method leaves the role as it is.
//
// When both apply, the address list wins: a listed account stays admin whatever the claim says, so the
// operator who named themselves cannot be locked out by a group change. Only the admin role is added or
// removed; operator and editor roles set on the admin's Members page (/admin/users) stand.
//
// An address counts only when it is the account's own: verified by a mailed code or by the login
// provider, or the first account of a mailless stack with closed sign-up, when it has a password
// (selfHostSignUp.ts). Nobody checks a typed address without a mailer, so an unverified account is never
// granted admin while ALPHA_OPEN_SIGNUP=true, and once sign-up is closed only the first account to sign
// up is. People brought in by an Open WebUI import keep their original dates and do not count as having
// signed up. A hosted deployment ignores ALPHA_ADMIN_EMAILS.
import { and, eq, lt, ne, or } from "drizzle-orm";
import { config } from "$lib/chat/server/config";
import { getDb, schema } from "$lib/chat/server/db/client";
import { selfHostEdition } from "$lib/chat/server/edition";
import { ORG_OIDC_PROVIDER_ID } from "$lib/chat/server/orgOidc";
import { signUpLimited } from "$lib/chat/server/selfHostSignUp";

/** The addresses ALPHA_ADMIN_EMAILS names, lower-cased; empty when unset. */
export function configuredAdminEmails(value: unknown): Set<string> {
	return new Set(
		String(value ?? "")
			.split(/[\s,]+/)
			.map((e) => e.trim().toLowerCase())
			.filter(Boolean)
	);
}

/** The addresses this deployment's ALPHA_ADMIN_EMAILS names: none on a hosted deployment, which ignores it. */
export function listedAdminEmails(): Set<string> {
	return selfHostEdition() ? configuredAdminEmails(Reflect.get(config, "ALPHA_ADMIN_EMAILS")) : new Set<string>();
}

/** The role a sign-in leaves on the account. */
export type SignInAdmin = "admin" | "not-admin" | "unchanged";

/** The stored role string after the change, or undefined when it needs none. Null means no staff role. */
export function nextRole(role: string | null | undefined, want: SignInAdmin): string | null | undefined {
	const roles = (role ?? "")
		.split(",")
		.map((r) => r.trim())
		.filter((r) => r && r !== "user");
	const has = roles.includes("admin");
	if (want === "admin" && !has) return [...roles, "admin"].join(",");
	if (want === "not-admin" && has) return roles.filter((r) => r !== "admin").join(",") || null;
	return undefined;
}

/** What this sign-in decides: the address list first, then the organisation's claim. */
export function signInAdmin(listedAdmin: boolean, claimRole: "admin" | "member" | undefined): SignInAdmin {
	if (listedAdmin || claimRole === "admin") return "admin";
	return claimRole === "member" ? "not-admin" : "unchanged";
}

// The organisation login's decision for the request now signing in, noted when Better Auth maps the
// provider's verified profile and read when the session is created in the same request.
const claimRoles = new WeakMap<object, "admin" | "member">();
export function noteOrgClaimRole(request: object, role: "admin" | "member"): void {
	claimRoles.set(request, role);
}
export function orgClaimRoleFor(request: object | undefined): "admin" | "member" | undefined {
	return request ? claimRoles.get(request) : undefined;
}

/**
 * The decision, kept pure: grant admin when the address is listed and is provably the account's own.
 */
export function grantsConfiguredAdmin(input: {
	listed: Set<string>;
	email: string | null | undefined;
	emailVerified: boolean;
	/** The first account to sign up on a mailless stack with closed sign-up, and it has a password. */
	firstPasswordAccount: boolean;
}): boolean {
	const email = input.email?.trim().toLowerCase();
	if (!email || !input.listed.has(email)) return false;
	return input.emailVerified || input.firstPasswordAccount;
}

/**
 * Did anyone sign up before this account? An imported person has no sign-in method, or only the
 * organisation's login, so neither counts. Ordered by (created_at, id), as undoLosingFirstSignUp is.
 */
async function olderSignUpExists(than: { id: string; createdAt: Date }): Promise<boolean> {
	const { user, account } = schema;
	const older = await getDb()
		.select({ id: user.id })
		.from(user)
		.innerJoin(account, eq(account.userId, user.id))
		.where(
			and(
				ne(account.providerId, ORG_OIDC_PROVIDER_ID),
				or(lt(user.createdAt, than.createdAt), and(eq(user.createdAt, than.createdAt), lt(user.id, than.id)))
			)
		)
		.limit(1);
	return older.length > 0;
}

/**
 * databaseHooks.session.create.after: set admin from ALPHA_ADMIN_EMAILS and the organisation's claim.
 * Returns what changed, or null when nothing did.
 */
export async function applySignInAdmin(
	userId: string,
	claimRole: "admin" | "member" | undefined
): Promise<"granted" | "removed" | null> {
	const listed = listedAdminEmails();
	if (listed.size === 0 && claimRole === undefined) return null;
	const { user } = schema;
	const [row] = await getDb()
		.select({ email: user.email, emailVerified: user.emailVerified, role: user.role, createdAt: user.createdAt })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	if (!row) return null;
	let listedAdmin = false;
	if (listed.size > 0) {
		const emailVerified = row.emailVerified === true;
		let firstPasswordAccount = false;
		if (!emailVerified && signUpLimited()) {
			const password = await getDb()
				.select({ id: schema.account.id })
				.from(schema.account)
				.where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, "credential")))
				.limit(1);
			firstPasswordAccount =
				password.length > 0 && !(await olderSignUpExists({ id: userId, createdAt: row.createdAt }));
		}
		listedAdmin = grantsConfiguredAdmin({ listed, email: row.email, emailVerified, firstPasswordAccount });
	}
	const want = signInAdmin(listedAdmin, claimRole);
	const role = nextRole(row.role, want);
	if (role === undefined) return null;
	await getDb().update(user).set({ role }).where(eq(user.id, userId));
	return want === "admin" ? "granted" : "removed";
}
