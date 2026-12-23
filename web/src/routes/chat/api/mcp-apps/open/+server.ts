// A click on an app's pill: calls its tool and returns the app's page to frame, or the confirmation card to
// answer first (server/mcp/apps/pills.ts). A POST, since the call may change something.
import { error, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { json } from "$lib/chat/server/api/utils/json";
import { enforceRequestRateLimits } from "$lib/chat/server/chat/rateLimit";
import { loadOwnedConversation } from "$lib/chat/server/loadOwnedConversation";
import { mcpAppsFor } from "$lib/chat/server/mcp/apps/config";
import { openPillFor, type OpenRefusal } from "$lib/chat/server/mcp/apps/pills";
import { resolveFaultInjection } from "$lib/chat/server/textGeneration/faultInjection";

const bodySchema = z.object({
	fnName: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
	conversationId: z.string().regex(/^[0-9a-f]{24}$/).optional(),
	confirmId: z.string().regex(/^[0-9a-f]{24}$/).optional(),
	held: z.boolean().optional(),
});

const STATUS: Record<OpenRefusal, number> = { unavailable: 404, needs_conversation: 409, not_allowed: 403, failed: 502 };
/** Opens a minute. A person clicks a few; each reaches somebody's server. */
const OPENS_PER_MINUTE = 30;

export const POST: RequestHandler = async ({ locals, request, getClientAddress }) => {
	if (!mcpAppsFor()) error(404, "Not found");
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	const { fnName, conversationId, confirmId, held } = parsed.data;
	const userId = locals.user?._id ?? locals.sessionId;
	if (!userId) error(401, "Unauthorized");
	await enforceRequestRateLimits({
		userId,
		clientAddress: getClientAddress(),
		event: "mcpAppOpen",
		perSession: { limit: OPENS_PER_MINUTE, windowMs: 60_000 },
	});
	const conversation = conversationId ? await loadOwnedConversation(locals, conversationId) : undefined;
	const outcome = await openPillFor(
		locals,
		{ fnName, ...(confirmId ? { confirmId } : {}), ...(held ? { held } : {}), ...(conversation ? { conversationId: conversation } : {}) },
		await resolveFaultInjection(request)
	);
	if (!outcome.ok) return json({ reason: outcome.reason }, { status: STATUS[outcome.reason] });
	return json(outcome.response);
};
