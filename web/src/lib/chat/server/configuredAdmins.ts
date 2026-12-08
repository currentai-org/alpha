// A self-hosted Alpha's first admin, from config instead of SQL.
//
// ALPHA_ADMIN_EMAILS lists addresses (comma- or space-separated, case ignored). Each sign-in of a listed
// account adds the admin role, so the operator names themselves in .env, signs in, and has /admin. The
// list only adds: taking an address off it removes nothing, and roles changed on the admin's Users page
// stand. Mapping roles from the organisation's own login is a separate setting.
//
// An address counts only when it is the account's own: verified by a mailed code or by the login
// provider, or the password account of a mailless stack with closed sign-up, which allows only one
// (selfHostSignUp.ts). With ALPHA_OPEN_SIGNUP=true and no mailer nobody checks a typed address, so an
// unverified account is never granted admin there. A hosted deployment ignores the setting.
import { and, eq } from "drizzle-orm";
import { config } from "$lib/chat/server/config";
import { getDb, schema } from "$lib/chat/server/db/client";
import { selfHostEdition } from "$lib/chat/server/edition";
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

/** The stored role string with admin added, or null when it already includes admin. */
export function withAdminRole(role: string | null | undefined): string | null {
	const roles = (role ?? "")
		.split(",")
		.map((r) => r.trim())
		.filter((r) => r && r !== "user");
	if (roles.includes("admin")) return null;
	return [...roles, "admin"].join(",");
}

/**
 * The decision, kept pure: grant admin when the address is listed and is provably the account's own.
 */
export function grantsConfiguredAdmin(input: {
	listed: Set<string>;
	email: string | null | undefined;
	emailVerified: boolean;
	/** A password account on a mailless stack whose password sign-up closes after the first account. */
	onlyPasswordAccount: boolean;
}): boolean {
	const email = input.email?.trim().toLowerCase();
	if (!email || !input.listed.has(email)) return false;
	return input.emailVerified || input.onlyPasswordAccount;
}

/** databaseHooks.session.create.after: on a self-host, a listed account gets admin as it signs in. */
export async function grantConfiguredAdmin(userId: string): Promise<boolean> {
	if (!selfHostEdition()) return false;
	const listed = configuredAdminEmails(Reflect.get(config, "ALPHA_ADMIN_EMAILS"));
	if (listed.size === 0) return false;
	const { user } = schema;
	const [row] = await getDb()
		.select({ email: user.email, emailVerified: user.emailVerified, role: user.role })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	if (!row) return false;
	const emailVerified = row.emailVerified === true;
	let onlyPasswordAccount = false;
	if (!emailVerified && signUpLimited()) {
		const password = await getDb()
			.select({ id: schema.account.id })
			.from(schema.account)
			.where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, "credential")))
			.limit(1);
		onlyPasswordAccount = password.length > 0;
	}
	const grant = grantsConfiguredAdmin({ listed, email: row.email, emailVerified, onlyPasswordAccount });
	if (!grant) return false;
	const role = withAdminRole(row.role);
	if (role === null) return false;
	await getDb().update(user).set({ role }).where(eq(user.id, userId));
	return true;
}
