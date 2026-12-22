/**
 * Removing someone from a workspace also cancels their invitations to it that are still pending, through
 * the app's beforeRemoveMember hook. Their invitations to other workspaces and other people's to this one
 * stay as they are, and an admin can invite the person again. The invitations that exist before the
 * removal are inserted directly.
 *
 * Real Postgres and the plugin's own endpoints, called with real session cookies from its own sign-up,
 * with the same hooks object the app's organization plugin receives.
 */
import { describe, it, expect, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { newId } from "$lib/chat/server/db/ids";
import { ORG_ROLES, WORKSPACE_MEMBER_ROLE_HOOKS } from "./betterAuth";

function buildTestAuth() {
	return betterAuth({
		database: drizzleAdapter(getDb(), { provider: "pg", schema, usePlural: false }),
		secret: "test-only-secret-never-used-outside-this-spec-file-32ch",
		// Only so the spec can mint a session through the plugin's own sign-up; the app itself signs
		// in by email code and OAuth.
		emailAndPassword: { enabled: true },
		plugins: [
			organization({
				creatorRole: "admin",
				roles: ORG_ROLES,
				organizationHooks: { ...WORKSPACE_MEMBER_ROLE_HOOKS },
			}),
		],
	});
}

const HOUR_MS = 60 * 60 * 1000;

describe.sequential("removing a workspace member who has other invitations pending", () => {
	const auth = buildTestAuth();
	const userIds: string[] = [];
	const organizationIds: string[] = [];

	afterEach(async () => {
		const db = getDb();
		while (organizationIds.length)
			await db.delete(schema.organization).where(eq(schema.organization.id, organizationIds.pop()!));
		while (userIds.length) await db.delete(schema.user).where(eq(schema.user.id, userIds.pop()!));
	});

	async function signUp(name: string) {
		const email = `${name}-${newId()}@example.org`.toLowerCase();
		const { headers, response } = await auth.api.signUpEmail({
			body: { email, password: "test-only-password-1234", name: "Ada Lovelace" },
			returnHeaders: true,
		});
		userIds.push(response.user.id);
		await getDb().update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, response.user.id));
		const cookie = (headers.get("set-cookie") ?? "").split(";")[0];
		return { userId: response.user.id, email, headers: new Headers({ cookie }) };
	}

	async function workspaceOf(adminId: string) {
		const id = newId();
		await getDb()
			.insert(schema.organization)
			.values({ id, name: "Removed member test", slug: `removed-member-${id}`, createdAt: new Date() });
		organizationIds.push(id);
		await getDb()
			.insert(schema.member)
			.values({ id: newId(), organizationId: id, userId: adminId, role: "admin", createdAt: new Date() });
		return id;
	}

	async function pendingInvitation(organizationId: string, email: string, inviterId: string) {
		const id = newId();
		await getDb()
			.insert(schema.invitation)
			.values({
				id,
				organizationId,
				email,
				role: "member",
				status: "pending",
				expiresAt: new Date(Date.now() + HOUR_MS),
				inviterId,
			});
		return id;
	}

	async function statusOf(invitationId: string) {
		const [row] = await getDb()
			.select({ status: schema.invitation.status })
			.from(schema.invitation)
			.where(eq(schema.invitation.id, invitationId));
		return row?.status;
	}

	/** A workspace whose invitee joined through one invitation, with the calls the tests make on it. */
	async function joinedWorkspace() {
		const admin = await signUp("admin");
		const invitee = await signUp("invitee");
		const organizationId = await workspaceOf(admin.userId);
		const accept = (invitationId: string) =>
			auth.api.acceptInvitation({ headers: invitee.headers, body: { invitationId } });
		await accept(await pendingInvitation(organizationId, invitee.email, admin.userId));

		async function remove() {
			const [row] = await getDb()
				.select({ id: schema.member.id })
				.from(schema.member)
				.where(and(eq(schema.member.organizationId, organizationId), eq(schema.member.userId, invitee.userId)));
			await auth.api.removeMember({
				headers: admin.headers,
				body: { memberIdOrEmail: row.id, organizationId },
			});
		}
		const open = () => auth.api.getFullOrganization({ headers: invitee.headers, query: { organizationId } });
		return { admin, invitee, organizationId, accept, remove, open };
	}

	it("leaves their invitation to another workspace, and another person's to this one, pending", async () => {
		const { admin, invitee, organizationId, remove } = await joinedWorkspace();
		const elsewhere = await pendingInvitation(await workspaceOf(admin.userId), invitee.email, admin.userId);
		const someoneElse = await pendingInvitation(organizationId, `other-${invitee.email}`, admin.userId);

		await remove();

		expect(await statusOf(elsewhere)).toBe("pending");
		expect(await statusOf(someoneElse)).toBe("pending");
	});

	it("lets them back in through an invitation an admin sends after the removal", async () => {
		const { admin, invitee, organizationId, accept, remove, open } = await joinedWorkspace();
		await remove();
		await expect(open()).rejects.toMatchObject({ statusCode: 403 });

		const again = await auth.api.createInvitation({
			headers: admin.headers,
			body: { email: invitee.email, role: "member", organizationId },
		});
		await accept(again.id);

		expect((await open())?.id).toBe(organizationId);
	});

	it.each([
		["as typed", (email: string) => email],
		["stored in capitals", (email: string) => email.toUpperCase()],
	])("refuses the second invitation after the removal (address %s)", async (_, stored) => {
		const { admin, invitee, organizationId, accept, remove, open } = await joinedWorkspace();
		const second = await pendingInvitation(organizationId, stored(invitee.email), admin.userId);
		await remove();

		const accepted = await accept(second).then(
			() => "accepted",
			(err: { statusCode?: number }) => err.statusCode
		);
		const opened = await open().then(
			() => "opened",
			(err: { statusCode?: number }) => err.statusCode
		);

		expect({ accepted, opened }).toEqual({ accepted: 400, opened: 403 });
	});
});
