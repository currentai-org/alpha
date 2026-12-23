// The apps this person has as pills, for the row above the chat's message box to draw. Which of them show in this chat is the
// page's own call (mcpApps/pillRules.ts), since it alone holds the chat's results.
import { error, type RequestHandler } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { mcpAppsFor } from "$lib/chat/server/mcp/apps/config";
import { listPills } from "$lib/chat/server/mcp/apps/pills";
import { resolveFaultInjection } from "$lib/chat/server/textGeneration/faultInjection";

export const GET: RequestHandler = async ({ locals, request }) => {
	if (!mcpAppsFor()) error(404, "Not found");
	return json({ pills: await listPills(locals, await resolveFaultInjection(request)) });
};
