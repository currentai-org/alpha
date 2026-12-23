// The apps in this person's Plugins list, for the row above the chat's message box, and their choice for one of
// them. Which can open in this chat is the page's own call (mcpApps/pillRules.ts), since it alone holds the
// chat's results.
import { error, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { json } from "$lib/chat/server/api/utils/json";
import { saveAppChoice } from "$lib/chat/server/mcp/apps/choices";
import { mcpAppsFor } from "$lib/chat/server/mcp/apps/config";
import { listPills } from "$lib/chat/server/mcp/apps/pills";
import { resolveFaultInjection } from "$lib/chat/server/textGeneration/faultInjection";

export const GET: RequestHandler = async ({ locals, request }) => {
	if (!mcpAppsFor()) error(404, "Not found");
	return json({ pills: await listPills(locals, await resolveFaultInjection(request)) });
};

const choiceSchema = z.object({
	fnName: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
	choice: z.enum(["off", "listed", "pinned"]),
});

export const POST: RequestHandler = async ({ locals, request }) => {
	if (!mcpAppsFor()) error(404, "Not found");
	const parsed = choiceSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid choice");
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!(await saveAppChoice(locals, parsed.data.fnName, parsed.data.choice))) error(409, "Too many choices");
	return json({ ok: true });
};
