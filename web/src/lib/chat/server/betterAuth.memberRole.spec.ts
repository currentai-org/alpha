/**
 * A workspace has two roles, admin and member. Better Auth's organization plugin still knows "owner"
 * (ORG_ROLES), and with creatorRole "admin" its own creator-only check guards "admin", not "owner",
 * so without the app's beforeUpdateMemberRole hook a workspace admin could set a member to "owner"
 * through /organization/update-member-role. This file pins the app's hook against that.
 *
 * Real Postgres and the plugin's own endpoint, called with a real session cookie from its own
 * sign-up, with the same hooks object the app's organization plugin receives. The control case
 * moves a member to member and back to admin, so the unchanged-role assertions can go red.
 */
import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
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
				// The settings from betterAuth.ts that the update-member-role route reads.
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
	const cookie = (headers.get("set-cookie") ?? "").split(";")[0];
	return { userId: response.user.id, headers: new Headers({ cookie }) };
}

async function addMember(organizationId: string, userId: string, role: string) {
	const id = newId();
	await getDb().insert(schema.member).values({ id, organizationId, userId, role, createdAt: new Date() });
	return id;
}

async function roleOf(memberId: string) {
	const [row] = await getDb()
		.select({ role: schema.member.role })
		.from(schema.member)
		.where(eq(schema.member.id, memberId));
	return row?.role;
}

describe.sequential("a workspace admin changing a member's role", () => {
	const userIds: string[] = [];
	const organizationIds: string[] = [];

	afterEach(async () => {
		const db = getDb();
		while (organizationIds.length)
			await db.delete(schema.organization).where(eq(schema.organization.id, organizationIds.pop()!));
		while (userIds.length) await db.delete(schema.user).where(eq(schema.user.id, userIds.pop()!));
	});

	async function workspaceWithAdminAndMember() {
		const auth = buildTestAuth();
		const admin = await signUp(auth, `role-admin-${newId()}@example.org`);
		const other = await signUp(auth, `role-member-${newId()}@example.org`);
		userIds.push(admin.userId, other.userId);
		const organizationId = newId();
		await getDb().insert(schema.organization).values({
			id: organizationId,
			name: "Member role test",
			slug: `member-role-${organizationId}`,
			createdAt: new Date(),
		});
		organizationIds.push(organizationId);
		await addMember(organizationId, admin.userId, "admin");
		const memberId = await addMember(organizationId, other.userId, "member");
		return { auth, headers: admin.headers, organizationId, memberId };
	}

	for (const role of ["owner", "admin,owner"]) {
		it(`is refused with a 400 when the role is "${role}", and the member's role is unchanged`, async () => {
			const { auth, headers, organizationId, memberId } = await workspaceWithAdminAndMember();

			await expect(
				auth.api.updateMemberRole({ headers, body: { memberId, role, organizationId } })
			).rejects.toMatchObject({ statusCode: 400 });

			expect(await roleOf(memberId)).toBe("member");
		});
	}

	it("control: admin and member can be set, member to admin and back", async () => {
		const { auth, headers, organizationId, memberId } = await workspaceWithAdminAndMember();

		await auth.api.updateMemberRole({ headers, body: { memberId, role: "admin", organizationId } });
		expect(await roleOf(memberId)).toBe("admin");

		await auth.api.updateMemberRole({ headers, body: { memberId, role: "member", organizationId } });
		expect(await roleOf(memberId)).toBe("member");
	});
});
