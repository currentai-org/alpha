// "counts only... structurally enforced, not just a UI choice." The workspace settings page
// only ever SHOWS this to an admin, but that's a UI choice on its own — this endpoint independently
// re-verifies the caller is an admin OF THIS ORGANIZATION before returning anything, the same
// per-request discipline built for bucket paths ("a users/<id>/ layout is organisation, not
// access control" — the workspace equivalent is "an admin-only UI is not an authorization check").
import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { eq } from "drizzle-orm";
import { getAuth } from "$lib/chat/server/betterAuth";
import { getDb } from "$lib/chat/server/db/client";
import { member } from "$lib/chat/server/db/schema";
import { getWorkspaceUsage } from "$lib/chat/server/workspaceUsage";
import { shadowUserId } from "$lib/chat/server/auth";
import { gatewaySpendByUser } from "$lib/chat/server/gatewaySpend";
import { gatewayUserId } from "$lib/chat/server/gatewayFallbackGate";
import { collections } from "$lib/chat/server/database";
import { ObjectId } from "bson";

export async function GET({ request, url }) {
	const organizationId = url.searchParams.get("organizationId");
	if (!organizationId) error(400, "organizationId is required");

	const session = await getAuth().api.getSession({ headers: request.headers });
	if (!session) error(401, "Not signed in");

	const members = await getDb()
		.select({ userId: member.userId, role: member.role })
		.from(member)
		.where(eq(member.organizationId, organizationId));

	const caller = members.find((m) => m.userId === session.user.id);
	const callerIsAdmin = caller?.role.split(",").includes("admin") ?? false;
	if (!callerIsAdmin) error(403, "Only a workspace admin can see usage");

	const memberIds = members.map((m) => m.userId);
	const usage = await getWorkspaceUsage(memberIds, organizationId);
	// What each member has spent this budget period, from the operator's gateway (gatewaySpend.ts). The
	// gateway knows a person by their doc-store id, or by their Open WebUI user id for an account imported
	// from Open WebUI (gatewayUserId); the page knows them by their account id.
	const docStoreIds = await Promise.all(memberIds.map(shadowUserId));
	const gatewayIds = await Promise.all(
		docStoreIds.map(async (id) => gatewayUserId(await collections.users.findOne({ _id: new ObjectId(id) })) ?? id)
	);
	const spend = await gatewaySpendByUser(gatewayIds);
	const perMember = usage.perMember.map((u, i) => ({ ...u, spend: spend.get(gatewayIds[i]) ?? null }));
	return json({ ...usage, perMember });
}
