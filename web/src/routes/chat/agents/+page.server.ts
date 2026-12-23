// Agents: chat with an outside agent the operator connected over the Agent Client Protocol.
import { error, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { agentsFor, shareableServerNames } from "$lib/chat/server/acp/access";
import { acpAgentsEnabled } from "$lib/chat/server/acp/gate";
import { multimodalEnabled } from "$lib/chat/server/multimodalMode";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
	if (!acpAgentsEnabled()) error(404, "Not found");
	const userId = locals.user?._id?.toString();
	if (!userId) redirect(302, `${base}/`);
	return {
		// The address and command stay on the server; the page needs only what to call each agent.
		agents: agentsFor(locals).map((a) => ({ name: a.name, title: a.title, local: a.kind === "local" })),
		shareable: await shareableServerNames(userId),
		pictures: multimodalEnabled(),
	};
};
