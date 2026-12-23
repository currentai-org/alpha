// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { z } from "zod";
import type { RequestHandler } from "./$types";
import { loadOwnedConversation } from "$lib/chat/server/loadOwnedConversation";
import { APP_CALL } from "$lib/chat/server/mcp/confirm";
import { submitElicitationAnswer } from "$lib/chat/server/mcp/elicitation";
import { allowToolForLaterTurns } from "$lib/chat/server/mcp/alwaysAllow";
import { unparkLongTaskFromWeb } from "$lib/chat/server/worker/longTaskQueue";
import { logger } from "$lib/chat/server/logger";

// Separate from the generation stream: the run that parked this may be on another
// instance entirely by the time this answer arrives — see db/schema.ts's mcpElicitations comment.
const bodySchema = z.object({
	elicitationId: z.string().min(1),
	action: z.enum(["accept", "decline", "cancel"]),
	// Shape-checked here only; the real check is against the stored requested schema
	// (submitElicitationAnswer re-validates server-side).
	content: z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
		.optional(),
	// "Always allow" on a confirmation card: a yes that also sets the tool to allow for later turns.
	always: z.literal(true).optional(),
});

export const POST: RequestHandler = async ({ params, locals, request }) => {
	const conversationId = await loadOwnedConversation(locals, params.id);

	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid elicitation response");
	if (parsed.data.always && parsed.data.action !== "accept") error(400, "Always allow is a yes");

	const result = await submitElicitationAnswer({
		elicitationId: parsed.data.elicitationId,
		conversationId,
		action: parsed.data.action,
		content: parsed.data.content,
	});

	if (!result.ok) error(result.status, result.error);
	// Saved before a parked task is queued again, so the run that makes this call reads it and the task's
	// next call to the same tool needs no card. Only a confirmation card's tool is set, a turn's or an app's; a failed save
	// leaves this yes standing, and the card says the choice was not kept.
	let always: string | null = null;
	if (parsed.data.always && (result.pending.inputKey === "confirm" || result.pending.inputKey === APP_CALL)) {
		always = await allowToolForLaterTurns(locals, result.pending).catch((err) => {
			logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[mcp-servers] could not save always allow");
			return null;
		});
		logger.info({ leg: "mcp-servers", server: result.pending.server, tool: result.pending.tool, saved: always !== null }, "[mcp-servers] always allow");
	}
	// A long task parked on this card (worker/longTask.ts) goes back in the queue to make the call. A job that
	// cannot be sent leaves it parked, and the card's deadline sweep sends it; the answer is already saved.
	await unparkLongTaskFromWeb(parsed.data.elicitationId).catch((err) =>
		logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[long-task] could not queue the parked task; the deadline sweep will")
	);

	// A resumed 2026-era call re-issues on a fresh turn against `result.pending`; there is no
	// blocking call left anywhere to unblock.
	return json({ ok: true, resume: result.resume, ...(parsed.data.always ? { always: always !== null } : {}) });
};
