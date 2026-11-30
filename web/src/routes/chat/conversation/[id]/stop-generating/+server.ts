// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { authCondition } from "$lib/chat/server/auth";
import { collections } from "$lib/chat/server/database";
import { AbortRegistry } from "$lib/chat/server/abortRegistry";
import { readGeneration } from "$lib/chat/server/generations";
import { logger } from "$lib/chat/server/logger";
import { planStopClamp } from "$lib/chat/server/chat/stopClamp";
import { conversationSealer, SealedHistoryError, sealedHistoryHttpError } from "$lib/chat/server/chat/sealedTurn";
import { error } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { ObjectId } from "bson";
import { z } from "zod";
import { MAC_SALT_PATTERN } from "$lib/chat/crypto/sealedShape";

const stopPointSchema = z.object({
	generationId: z.string().uuid(),
	seenContentLength: z.number().int().nonnegative(),
});

// The stopped answer's opened body, sent on a second request when the first one answered
// `{ sealedClamp }`: the stored answer is sealed and the server cannot cut what it cannot read.
const openedSchema = z.object({
	id: z.string().min(1).max(100),
	rev: z.number().int().nonnegative(),
	body: z.record(z.string(), z.unknown()),
	salt: z.optional(z.string().regex(MAC_SALT_PATTERN)),
});

/**
 * Ideally, we'd be able to detect the client-side abort, see https://github.com/huggingface/chat-ui/pull/88#issuecomment-1523173850
 */
export async function POST({ params, locals, request }) {
	if (!locals.user && !locals.sessionId) {
		error(401, "Unauthorized");
	}

	const conversationId = new ObjectId(params.id);

	const conversation = await collections.conversations.findOne({
		_id: conversationId,
		...authCondition(locals),
	});

	if (!conversation) {
		error(404, "Conversation not found");
	}

	// Optional stop point from the stopping client (see AbortedGeneration).
	// Parsed leniently: a stop must succeed even with a missing or malformed
	// body (legacy clients send none).
	let stopPoint: z.infer<typeof stopPointSchema> | undefined;
	let opened: z.infer<typeof openedSchema> | undefined;
	try {
		const raw: unknown = await request.json();
		stopPoint = stopPointSchema.parse(raw);
		const body = (raw as { opened?: unknown }).opened;
		if (body !== undefined) opened = openedSchema.parse(body);
	} catch {
		// A malformed body is a stop with no clamp; a malformed `opened` is a stop point with no body.
		opened = undefined;
	}

	// Write the marker before aborting the in-process registry so a finalize
	// triggered by a same-pod abort always finds the stop point on it.
	await collections.abortedGenerations.updateOne(
		{ conversationId },
		{
			// The stop point only: the opened body is the person's words and never goes in the marker.
			$set: {
				updatedAt: new Date(),
				...(stopPoint && { generationId: stopPoint.generationId, seenContentLength: stopPoint.seenContentLength }),
			},
			$setOnInsert: { createdAt: new Date() },
		},
		{ upsert: true }
	);

	AbortRegistry.getInstance().abort(conversationId.toString());

	let clamp: Awaited<ReturnType<typeof clampIfAlreadyFinished>> | undefined;
	if (stopPoint) {
		try {
			clamp = await clampIfAlreadyFinished(conversationId, stopPoint, opened);
		} catch (err) {
			if (err instanceof SealedHistoryError) {
				// The body sent is not the answer as stored. Nothing was written; the browser can reopen and resend.
				logger.warn({ event: "stop-clamp-refused", code: err.code, conversationId: params.id }, "[stop] sealed clamp refused");
				sealedHistoryHttpError(err);
			}
			// Loud, and never a plaintext write: the answer stays as stored, past the stop point.
			logger.error(err, "[stop] could not apply the stop point to a finished answer");
			clamp = { kind: "failed" };
		}
	}

	if (clamp?.kind === "needs_body") {
		return json({ sealedClamp: { messageId: clamp.messageId, rev: clamp.rev } });
	}
	if (clamp?.kind === "failed") return json({ clamp: "failed" });
	return new Response();
}

// How long to wait for the stopped generation to reach a terminal state. An abort normally unwinds
// in well under a second; a cross-pod stop waits on the marker watcher's poll as well.
const SETTLE_POLLS = 12;
const SETTLE_POLL_MS = 400;

/**
 * Apply the stop point to an answer that had already finished on the server.
 *
 * The generation's own finalize clamps an aborted run to the stop point. A run that completed
 * before the stop arrived has no abort to unwind, so without this the reload shows the whole
 * answer, including the part smooth mode had not yet revealed when Stop was pressed. This waits
 * for the generation to settle, then clamps the stored message; a run that was really aborted
 * is already at or under the stop point, so the clamp finds nothing left to do. The client
 * awaits this response before it reloads.
 */
async function clampIfAlreadyFinished(
	conversationId: ObjectId,
	stopPoint: z.infer<typeof stopPointSchema>,
	opened: z.infer<typeof openedSchema> | undefined
): Promise<{ kind: "none" | "written" | "failed" } | { kind: "needs_body"; messageId: string; rev: number }> {
	const generation = await settledGeneration(stopPoint.generationId);
	if (generation?.status !== "complete" || !generation.messageId) return { kind: "none" };

	const conversation = await collections.conversations.findOne({ _id: conversationId });
	const message = conversation?.messages.find((m) => m.id === generation.messageId);
	if (!conversation || !message) return { kind: "none" };
	// A sealed answer is cut from the body the browser opened and sealed again.
	const plan = await planStopClamp({
		message,
		conversationId: conversationId.toString(),
		seenContentLength: stopPoint.seenContentLength,
		opened,
		sealerFor: () => conversationSealer(conversationId.toString(), conversation),
	});
	if (plan.kind !== "write") return plan;

	// Replace by id, and only while the stored answer is the one the plan was made from: a reseal in
	// between moved its revision, and this write would put an older cut over it.
	const result = await collections.conversations.modifyOne({ _id: conversationId }, (current) => {
		const now = current.messages?.find((m) => m.id === message.id);
		if (!now || now.sealedRev !== message.sealedRev) return null;
		return {
			$set: {
				messages: current.messages.map((m) => (m.id === message.id ? plan.message : m)),
				updatedAt: new Date(),
			},
		};
	});
	return { kind: result.modifiedCount ? "written" : "none" };
}

async function settledGeneration(generationId: string) {
	let generation = await readGeneration(generationId);
	for (let i = 0; generation?.status === "in_flight" && i < SETTLE_POLLS; i++) {
		await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
		generation = await readGeneration(generationId);
	}
	return generation;
}
