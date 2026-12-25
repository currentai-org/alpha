/**
 * A workspace invitation gives one of the two roles the settings page knows, admin or member. Better
 * Auth's organization plugin also accepts its built-in "owner", which the page neither shows nor counts
 * in its last-admin rule, so the app's own `beforeCreateWorkspaceInvitation` hook refuses it.
 *
 * Real Postgres and the plugin's own invite endpoint, called with a real session cookie, wired to the
 * same hook object betterAuth.ts passes the plugin. The control case must create rows, so the zero-row
 * assertion in the refusal case is a count that can go red.
 */
import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { getDb } from "$lib/chat/server/db/client";
import * as schema from "$lib/chat/server/db/schema";
import { newId } from "$lib/chat/server/db/ids";
import { ORG_ROLES, beforeCreateWorkspaceInvitation } from "./betterAuth";

function buildTestAuth() {
	return betterAuth({
		database: drizzleAdapter(getDb(), { provider: "pg", schema, usePlural: false }),
		secret: "test-only-secret-never-used-outside-this-spec-file-32ch",
		// Only so the spec can mint a session through the plugin's own sign-up.
		emailAndPassword: { enabled: true },
		plugins: [
			organization({
				creatorRole: "admin",
				roles: ORG_ROLES,
				sendInvitationEmail: async () => {},
				organizationHooks: { beforeCreateInvitation: beforeCreateWorkspaceInvitation },
			}),
		],
	});
}

async function invitationRolesFor(organizationId: string) {
	const rows = await getDb()
		.select({ role: schema.invitation.role })
		.from(schema.invitation)
		.where(eq(schema.invitation.organizationId, organizationId));
	return rows.map((r) => r.role).sort();
}

describe.sequential("a workspace invitation's role", () => {
	const userIds: string[] = [];
	const organizationIds: string[] = [];

	afterEach(async () => {
		const db = getDb();
		while (organizationIds.length)
			await db.delete(schema.organization).where(eq(schema.organization.id, organizationIds.pop()!));
		while (userIds.length) await db.delete(schema.user).where(eq(schema.user.id, userIds.pop()!));
	});

	async function adminOfAWorkspace(auth: ReturnType<typeof buildTestAuth>) {
		const { headers, response } = await auth.api.signUpEmail({
			body: { email: `invite-role-${newId()}@example.org`, password: "test-only-password-1234", name: "Ada Lovelace" },
			returnHeaders: true,
		});
		userIds.push(response.user.id);
		const db = getDb();
		const organizationId = newId();
		await db
			.insert(schema.organization)
			.values({ id: organizationId, name: "Invite role test", slug: `invite-role-${organizationId}`, createdAt: new Date() });
		organizationIds.push(organizationId);
		await db
			.insert(schema.member)
			.values({ id: newId(), organizationId, userId: response.user.id, role: "admin", createdAt: new Date() });
		return { organizationId, headers: new Headers({ cookie: (headers.get("set-cookie") ?? "").split(";")[0] }) };
	}

	it.each([["owner"], [["admin", "owner"]]])("is refused when it names a role the app does not have (%j), and no invitation is made", async (role) => {
		const auth = buildTestAuth();
		const { organizationId, headers } = await adminOfAWorkspace(auth);

		await expect(
			auth.api.createInvitation({
				headers,
				body: { email: `invitee-${newId()}@example.org`, role: role as "member", organizationId },
			})
		).rejects.toMatchObject({ statusCode: 400 });

		expect(await invitationRolesFor(organizationId)).toEqual([]);
	});

	it("control: admin and member invitations from the same workspace are made", async () => {
		const auth = buildTestAuth();
		const { organizationId, headers } = await adminOfAWorkspace(auth);

		for (const role of ["admin", "member"] as const) {
			await auth.api.createInvitation({ headers, body: { email: `invitee-${newId()}@example.org`, role, organizationId } });
		}

		expect(await invitationRolesFor(organizationId)).toEqual(["admin", "member"]);
	});
});
