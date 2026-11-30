import { error } from "@sveltejs/kit";
import { z } from "zod";
import { json } from "$lib/chat/server/api/utils/json";
import { loadOwnedConversation } from "$lib/chat/server/loadOwnedConversation";
import { backgroundTasksFor } from "$lib/chat/server/db/backgroundTasks";
import { longTasksAvailable } from "$lib/chat/server/mcp/backgroundTaskKit";
import { resumeLongTaskFromWeb } from "$lib/chat/server/worker/longTaskQueue";
import { logger } from "$lib/chat/server/logger";
import type { RequestHandler } from "./$types";

// A conversation's background tasks (run_in_background, worker/longTask.ts), for the notice above its
// composer: one queued or running shows that its answer is on the way, and one whose worker died shows
// "resume?". A conversation the caller does not own is a 404 (loadOwnedConversation.ts).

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
			task: t.task.slice(0, TASK_PREVIEW_CHARS),
			createdAt: t.createdAt,
		})),
	});
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const convId = await loadOwnedConversation(locals, params.id);
	if (!longTasksAvailable()) error(404, "Background tasks are not available here.");
	const body = z
		.object({ taskId: z.string().uuid(), action: z.literal("resume") })
		.safeParse(await request.json().catch(() => null));
	if (!body.success) error(400, "Invalid request body.");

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
