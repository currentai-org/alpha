// /admin → Members lists every account on this deployment, with the steps for someone who leaves.
//
// * Block ends every session the person holds at once and refuses each new one, through any sign-in method
//   (Better Auth's admin plugin: banUser deletes their sessions, and its session hook refuses a banned
//   account). Unblock lets them sign in again. Nothing they made is touched.
// * Delete erases the person's chats, files and settings and then the account and its sign-in methods: the
//   same wipe as their own "Delete account" (wipeUserData.ts), which keeps safety reports.
// * Role sets the staff role adminRoles.ts reads; ALPHA_ADMIN_EMAILS and an organisation login's admin
//   claim still add or remove the admin role at that person's next sign-in (configuredAdmins.ts).
//
// Each needs the matching `user` permission, which only the admin role holds, and Better Auth checks it again
// from the caller's own session. No admin can block, delete or change the role of their own account here, so
// the page cannot lock out the person using it. Nor can anyone block or delete an address on
// ALPHA_ADMIN_EMAILS: the operator who listed it is promised they cannot be locked out, so it comes off the
// list first.
import { error, fail, redirect } from "@sveltejs/kit";
import { desc, eq } from "drizzle-orm";
import { adminActor, isAdminPermitted, requireAdminPermission } from "$lib/chat/server/adminAuth";
import { adminRoles } from "$lib/chat/server/adminRoles";
import { listedAdminEmails } from "$lib/chat/server/configuredAdmins";
import { shadowUserId } from "$lib/chat/server/auth";
import { getAuth } from "$lib/chat/server/betterAuth";
import { getDb, schema } from "$lib/chat/server/db/client";
import { logAdminActionSafe } from "$lib/chat/server/db/adminAudit";
import { wipeUserData } from "$lib/chat/server/db/wipeUserData";
import { logger } from "$lib/chat/server/logger";
import { CustodialWipeError } from "$lib/chat/server/storage/custodialStorage";
import { base } from "$lib/chat/paths";
import type { Actions, PageServerLoad } from "./$types";

/** The most rows the page lists, newest first. */
const LIST_LIMIT = 500;

const ROLES = Object.keys(adminRoles) as (keyof typeof adminRoles)[];

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!(await isAdminPermitted({ cookies, locals }, { user: "list" }))) redirect(303, `${base}/admin`);
	const rows = await getDb()
		.select({
			id: schema.user.id,
			name: schema.user.name,
			email: schema.user.email,
			role: schema.user.role,
			banned: schema.user.banned,
			createdAt: schema.user.createdAt,
		})
		.from(schema.user)
		.orderBy(desc(schema.user.createdAt))
		.limit(LIST_LIMIT);
	return {
		members: rows.map((r) => ({
			id: r.id,
			name: r.name,
			email: r.email,
			role: r.role ?? "user",
			blocked: r.banned === true,
			joined: r.createdAt.toISOString(),
		})),
		limit: LIST_LIMIT,
		roles: ROLES,
		self: locals.user?.betterAuthUserId ?? null,
		canDelete: await isAdminPermitted({ cookies, locals }, { user: "delete" }),
	};
};

type Event = Parameters<Actions[string]>[0];

/** The member the form names, refused when it is the caller's own account. */
async function target(event: Event): Promise<{ id: string; email: string; form: FormData } | { refused: string }> {
	const form = await event.request.formData();
	const id = String(form.get("id") ?? "");
	if (!id) return { refused: "No member was named." };
	if (id === event.locals.user?.betterAuthUserId) return { refused: "You cannot do this to your own account." };
	const [row] = await getDb().select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, id));
	if (!row) return { refused: "That member no longer exists." };
	return { id, email: row.email, form };
}

/** Why a block or delete of this address is refused, when it is on ALPHA_ADMIN_EMAILS. */
function listedRefusal(email: string): string | null {
	return listedAdminEmails().has(email.toLowerCase())
		? `${email} is on ALPHA_ADMIN_EMAILS. Take it off that list and restart Alpha first.`
		: null;
}

/** Better Auth's refusal, as a form error rather than a 500. */
function refusal(e: unknown): string {
	const message = (e as { body?: { message?: string }; message?: string })?.body?.message ?? (e as Error)?.message;
	return message || "Better Auth refused the change.";
}

export const actions: Actions = {
	block: async (event) => {
		await requireAdminPermission(event, { user: "ban" });
		const t = await target(event);
		if ("refused" in t) return fail(400, { error: t.refused });
		const listed = listedRefusal(t.email);
		if (listed) return fail(400, { error: listed });
		try {
			await getAuth().api.banUser({ body: { userId: t.id, banReason: "Blocked by an admin" }, headers: event.request.headers });
		} catch (e) {
			return fail(400, { error: refusal(e) });
		}
		logAdminActionSafe({
			actor: await adminActor(event.cookies, event.locals),
			action: "user.block",
			target: t.email,
			summary: "blocked; every session ended",
			ip: event.getClientAddress(),
		});
		return { done: `Blocked ${t.email}. Every session they held has ended.` };
	},
	unblock: async (event) => {
		await requireAdminPermission(event, { user: "ban" });
		const t = await target(event);
		if ("refused" in t) return fail(400, { error: t.refused });
		try {
			await getAuth().api.unbanUser({ body: { userId: t.id }, headers: event.request.headers });
		} catch (e) {
			return fail(400, { error: refusal(e) });
		}
		logAdminActionSafe({
			actor: await adminActor(event.cookies, event.locals),
			action: "user.unblock",
			target: t.email,
			summary: "unblocked",
			ip: event.getClientAddress(),
		});
		return { done: `Unblocked ${t.email}.` };
	},
	role: async (event) => {
		await requireAdminPermission(event, { user: "set-role" });
		const t = await target(event);
		if ("refused" in t) return fail(400, { error: t.refused });
		const role = String(t.form.get("role") ?? "");
		if (!(ROLES as string[]).includes(role)) return fail(400, { error: `There is no role "${role}".` });
		try {
			await getAuth().api.setRole({
				body: { userId: t.id, role: role as keyof typeof adminRoles },
				headers: event.request.headers,
			});
		} catch (e) {
			return fail(400, { error: refusal(e) });
		}
		logAdminActionSafe({
			actor: await adminActor(event.cookies, event.locals),
			action: "user.role",
			target: t.email,
			summary: `role set to ${role}`,
			ip: event.getClientAddress(),
		});
		return { done: `${t.email} now has the ${role} role.` };
	},
	delete: async (event) => {
		await requireAdminPermission(event, { user: "delete" });
		const t = await target(event);
		if ("refused" in t) return fail(400, { error: t.refused });
		const listed = listedRefusal(t.email);
		if (listed) return fail(400, { error: listed });
		if (String(t.form.get("confirm") ?? "").trim().toLowerCase() !== t.email.toLowerCase()) {
			return fail(400, { error: `Type ${t.email} to confirm the delete.` });
		}
		try {
			// Their data first, then the account: a file delete that fails leaves the account whole to retry.
			await wipeUserData({ userId: await shadowUserId(t.id), deleteAccount: true });
		} catch (e) {
			if (e instanceof CustodialWipeError) return fail(502, { error: "Their uploaded files could not be deleted, so nothing was. Try again." });
			logger.error({ err: e }, "[admin/users] wipe failed");
			error(503, "Could not delete this member right now. Try again.");
		}
		// The wipe removes the account through the person's own row in `users`, which exists only once they
		// have opened the app. An account that never did is removed here.
		const [left] = await getDb().select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.id, t.id));
		if (left) {
			try {
				await getAuth().api.removeUser({ body: { userId: t.id }, headers: event.request.headers });
			} catch (e) {
				return fail(400, { error: refusal(e) });
			}
		}
		logAdminActionSafe({
			actor: await adminActor(event.cookies, event.locals),
			action: "user.delete",
			target: t.email,
			summary: "account and data deleted",
			ip: event.getClientAddress(),
		});
		return { done: `Deleted ${t.email} and everything they made here.` };
	},
};
