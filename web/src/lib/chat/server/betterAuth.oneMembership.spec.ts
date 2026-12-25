/**
 * One person has at most one membership in a workspace. Remove deletes one member row by its id, so a
 * second row for the same person would keep their access after an admin removed them.
 *
 * Better Auth's accept-invitation route adds a member row without looking for one that exists, and its
 * "already invited" check is a read before an insert, so two pending invitations to one address are
 * possible. The invitations here are inserted directly for that reason.
 *
 * Real Postgres and the plugin's own endpoints, called with real session cookies from its own sign-up,
 * through the same adapter the app uses.
 */
import { describe, it, expect, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { newId } from "$lib/chat/server/db/ids";
import { ORG_ROLES, WORKSPACE_MEMBER_ROLE_HOOKS } from "./betterAuth";
import { authDatabase } from "./authDatabase";

function buildTestAuth() {
	return betterAuth({
		database: authDatabase(),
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

type TestAuth = ReturnType<typeof buildTestAuth>;

async function signUp(auth: TestAuth, email: string) {
	const { headers, response } = await auth.api.signUpEmail({
		body: { email, password: "test-only-password-1234", name: "Ada Lovelace" },
		returnHeaders: true,
	});
	await getDb().update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, response.user.id));
	const cookie = (headers.get("set-cookie") ?? "").split(";")[0];
	return { userId: response.user.id, headers: new Headers({ cookie }) };
}

function addMember(organizationId: string, userId: string, role: string) {
	return getDb().insert(schema.member).values({ id: newId(), organizationId, userId, role, createdAt: new Date() });
}

function membershipsOf(organizationId: string, userId: string) {
	return getDb()
		.select({ id: schema.member.id, role: schema.member.role })
		.from(schema.member)
		.where(and(eq(schema.member.organizationId, organizationId), eq(schema.member.userId, userId)));
}

describe.sequential("one membership per person per workspace", () => {
	const userIds: string[] = [];
	const organizationIds: string[] = [];

	afterEach(async () => {
		const db = getDb();
		while (organizationIds.length)
			await db.delete(schema.organization).where(eq(schema.organization.id, organizationIds.pop()!));
		while (userIds.length) await db.delete(schema.user).where(eq(schema.user.id, userIds.pop()!));
	});

	async function workspaceWithAdmin() {
		const auth = buildTestAuth();
		const admin = await signUp(auth, `one-admin-${newId()}@example.org`);
		const email = `one-invitee-${newId()}@example.org`.toLowerCase();
		const invitee = await signUp(auth, email);
		userIds.push(admin.userId, invitee.userId);
		const organizationId = newId();
		await getDb().insert(schema.organization).values({
			id: organizationId,
			name: "One membership test",
			slug: `one-membership-${organizationId}`,
			createdAt: new Date(),
		});
		organizationIds.push(organizationId);
		await addMember(organizationId, admin.userId, "admin");

		async function invite(role: "admin" | "member") {
			const id = newId();
			await getDb().insert(schema.invitation).values({
				id,
				organizationId,
				email,
				role,
				status: "pending",
				expiresAt: new Date(Date.now() + 60 * 60 * 1000),
				inviterId: admin.userId,
			});
			return id;
		}
		const accept = (invitationId: string) =>
			auth.api.acceptInvitation({ headers: invitee.headers, body: { invitationId } });
		return { auth, admin, invitee, organizationId, invite, accept };
	}

	it("the database refuses a second membership row for the same person and workspace", async () => {
		const { invitee, organizationId } = await workspaceWithAdmin();
		await addMember(organizationId, invitee.userId, "member");

		const second = await addMember(organizationId, invitee.userId, "member").then(
			() => "inserted",
			(err: { code?: string; cause?: { code?: string } }) => err.cause?.code ?? err.code
		);

		expect(second).toBe("23505");
		expect(await membershipsOf(organizationId, invitee.userId)).toHaveLength(1);
	});

	it("control: one person can belong to two workspaces, and two people to one", async () => {
		const first = await workspaceWithAdmin();
		const second = await workspaceWithAdmin();

		await addMember(first.organizationId, first.invitee.userId, "member");
		await addMember(second.organizationId, first.invitee.userId, "member");

		expect(await membershipsOf(first.organizationId, first.invitee.userId)).toHaveLength(1);
		expect(await membershipsOf(second.organizationId, first.invitee.userId)).toHaveLength(1);
	});

	it("two invitations accepted one after the other leave one membership, and Remove ends the person's access", async () => {
		const { auth, admin, invitee, organizationId, invite, accept } = await workspaceWithAdmin();
		const invitations = [await invite("member"), await invite("member")];

		for (const id of invitations) await accept(id);

		const rows = await membershipsOf(organizationId, invitee.userId);
		expect(rows).toHaveLength(1);
		const open = () =>
			auth.api.getFullOrganization({ headers: invitee.headers, query: { organizationId } });
		expect((await open())?.id).toBe(organizationId);

		await auth.api.removeMember({
			headers: admin.headers,
			body: { memberIdOrEmail: rows[0].id, organizationId },
		});

		expect(await membershipsOf(organizationId, invitee.userId)).toEqual([]);
		await expect(open()).rejects.toMatchObject({ statusCode: 403 });
		// Neither invitation went back to pending, which would let the removed person accept it again.
		for (const id of invitations) await expect(accept(id)).rejects.toMatchObject({ statusCode: 400 });
	});

	it("two invitations accepted at the same moment leave one membership and no error", async () => {
		const { invitee, organizationId, invite, accept } = await workspaceWithAdmin();
		const invitations = [await invite("member"), await invite("member")];

		await Promise.all(invitations.map(accept));

		expect(await membershipsOf(organizationId, invitee.userId)).toHaveLength(1);
	});

	it("accepting a second invitation does not change the role the person already has", async () => {
		const { invitee, organizationId, invite, accept } = await workspaceWithAdmin();
		await accept(await invite("member"));
		await accept(await invite("admin"));

		expect((await membershipsOf(organizationId, invitee.userId)).map((m) => m.role)).toEqual(["member"]);
	});
});
