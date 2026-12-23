// A request an open app made of its own server (server/mcp/apps/appRequests.ts): a tool call, or a resource read
// or listed. A POST, since a call may change something. `fnName` is the app the page has open, not anything the
// app said.
import { error, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import type { McpAppRequestRefusal } from "$lib/chat/mcpApps/payload";
import { json } from "$lib/chat/server/api/utils/json";
import { enforceRequestRateLimits } from "$lib/chat/server/chat/rateLimit";
import { loadOwnedConversation } from "$lib/chat/server/loadOwnedConversation";
import { appRequestFor } from "$lib/chat/server/mcp/apps/appRequests";
import { mcpAppsFor } from "$lib/chat/server/mcp/apps/config";
import { resolveFaultInjection } from "$lib/chat/server/textGeneration/faultInjection";

const MAX_ARGUMENT_CHARS = 100_000;
const bodySchema = z.object({
	fnName: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
	conversationId: z.string().regex(/^[0-9a-f]{24}$/).optional(),
	request: z.discriminatedUnion("method", [
		z.object({
			method: z.literal("tools/call"),
			name: z.string().min(1).max(256),
			arguments: z
				.record(z.string(), z.unknown())
				.refine((a) => JSON.stringify(a).length <= MAX_ARGUMENT_CHARS, { message: "Arguments are too long" }),
			confirmId: z.string().regex(/^[0-9a-f]{24}$/).optional(),
			quiet: z.boolean().optional(),
		}),
		z.object({ method: z.literal("resources/read"), uri: z.string().min(1).max(2_048) }),
		z.object({ method: z.literal("resources/list"), cursor: z.string().max(2_048).optional() }),
	]),
});

const STATUS: Record<McpAppRequestRefusal, number> = {
	unavailable: 404,
	not_offered: 403,
	blocked: 403,
	needs_conversation: 409,
	busy: 409,
	not_allowed: 403,
	too_long: 413,
	too_large: 502,
	failed: 502,
};
/** An app that refreshes twice a second fits; a runaway loop does not. Apart from the limit on opening apps. */
const REQUESTS_PER_MINUTE = 120;

export const POST: RequestHandler = async ({ locals, request, getClientAddress }) => {
	if (!mcpAppsFor()) error(404, "Not found");
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	const userId = locals.user?._id ?? locals.sessionId;
	if (!userId) error(401, "Unauthorized");
	await enforceRequestRateLimits({
		userId,
		clientAddress: getClientAddress(),
		event: "mcpAppRequest",
		perSession: { limit: REQUESTS_PER_MINUTE, windowMs: 60_000 },
	});
	const { conversationId, fnName } = parsed.data;
	const outcome = await appRequestFor(locals, fnName, parsed.data.request, {
		...(conversationId ? { conversationId: await loadOwnedConversation(locals, conversationId) } : {}),
		signal: request.signal,
		faultInjection: await resolveFaultInjection(request),
	});
	if (!outcome.ok) return json({ reason: outcome.reason }, { status: STATUS[outcome.reason] });
	return json(outcome.response);
};
