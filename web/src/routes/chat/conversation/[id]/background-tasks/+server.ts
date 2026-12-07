import { error } from "@sveltejs/kit";
import { z } from "zod";
import { ObjectId } from "bson";
import { json } from "$lib/chat/server/api/utils/json";
import { loadOwnedConversation } from "$lib/chat/server/loadOwnedConversation";
import { backgroundTasksFor, cancelBackgroundTask, dismissBackgroundTask } from "$lib/chat/server/db/backgroundTasks";
import { collections } from "$lib/chat/server/database";
import { dbConfirmStore } from "$lib/chat/server/mcp/confirm";
import { longTasksAvailable } from "$lib/chat/server/mcp/backgroundTaskKit";
import { resumeLongTaskFromWeb } from "$lib/chat/server/worker/longTaskQueue";
import { logger } from "$lib/chat/server/logger";
import type { RequestHandler } from "./$types";

// A conversation's background tasks (run_in_background, worker/longTask.ts), for the notice above its
// composer: one queued or running shows that its answer is on the way with Cancel, one whose worker died shows
// "resume?", and one that failed says why until the person dismisses it. A conversation the caller does not own
// is a 404 (loadOwnedConversation.ts). A canceled task that was parked names its card (`cardId`), so the page
// shows that card as canceled rather than still asking; the card's text may be sealed, so the server cannot
// rewrite it.

/** How much of a task's text the notice gets: enough to tell two tasks apart. */
const TASK_PREVIEW_CHARS = 200;

export const GET: RequestHandler = async ({ locals, params }) => {
	const convId = await loadOwnedConversation(locals, params.id);
	// Where no worker runs, no task was ever queued: skip the query.
	if (!longTasksAvailable()) return json({ tasks: [] });
	const tasks = await backgroundTasksFor(convId.toString());
	return json({
		tasks: tasks.map((t) => ({
			id: t.id,
			state: t.state,
			reason: t.reason,
			dismissed: Boolean(t.dismissedAt),
			task: t.task.slice(0, TASK_PREVIEW_CHARS),
			createdAt: t.createdAt,
			cardId: t.state === "canceled" ? t.confirmId : null,
		})),
	});
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const convId = await loadOwnedConversation(locals, params.id);
	if (!longTasksAvailable()) error(404, "Background tasks are not available here.");
	const body = z
		.object({ taskId: z.string().uuid(), action: z.enum(["resume", "cancel", "dismiss"]) })
		.safeParse(await request.json().catch(() => null));
	if (!body.success) error(400, "Invalid request body.");

	if (body.data.action === "dismiss") {
		const dismissed = await dismissBackgroundTask(body.data.taskId, convId.toString());
		return dismissed ? json({ ok: true }) : json({ ok: false, reason: "not_failed" }, { status: 409 });
	}
	if (body.data.action === "cancel") {
		const canceled = await cancelBackgroundTask(body.data.taskId, convId.toString());
		// Already done, failed or canceled: nothing to stop, and the notice reloads.
		if (!canceled) return json({ ok: false, reason: "not_running" }, { status: 409 });
		// A parked task's card is closed as unanswered, so an answer sent after this (another tab, a stale page)
		// is refused as already answered and makes no call. False when it was answered first: that answer is
		// saved, and the canceled task never runs it.
		const closedCard = canceled.confirmId && ObjectId.isValid(canceled.confirmId) ? await dbConfirmStore(convId).expire(canceled.confirmId) : false;
		// A turn already posted is stopped the way the stop button stops one: the worker's turn watches this
		// marker and ends, keeping its answer so far. A queued task never starts: the run's claim refuses it.
		if (canceled.generationId) {
			await collections.abortedGenerations.updateOne(
				{ conversationId: convId },
				{ $set: { updatedAt: new Date(), generationId: canceled.generationId }, $setOnInsert: { createdAt: new Date() } },
				{ upsert: true }
			);
		}
		logger.info({ leg: "long-task", taskId: body.data.taskId, stoppedTurn: Boolean(canceled.generationId), closedCard }, "[long-task] canceled");
		return json({ ok: true });
	}

	const started = Date.now();
	let resumed: boolean;
	try {
		resumed = await resumeLongTaskFromWeb(body.data.taskId, convId.toString());
	} catch (err) {
		logger.error(
			{ leg: "long-task", taskId: body.data.taskId, ms: Date.now() - started, err: err instanceof Error ? err.message : String(err) },
			"[long-task] could not queue a resumed task"
		);
		error(503, "The task could not be queued. Try again.");
	}
	logger.info({ leg: "long-task", taskId: body.data.taskId, resumed, ms: Date.now() - started }, "[long-task] resume");
	// Already resumed (a second click, another tab) or finished: nothing to do, and the notice reloads.
	if (!resumed) return json({ ok: false, reason: "not_interrupted" }, { status: 409 });
	return json({ ok: true });
};
