import type { RequestHandler } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { liveBackgroundTasksFor } from "$lib/chat/server/db/backgroundTasks";
import { longTasksAvailable } from "$lib/chat/server/mcp/backgroundTaskKit";
import { logger } from "$lib/chat/server/logger";

// The person's long tasks still on their way, across every conversation, for the sidebar
// (stores/waitingTasks.svelte.ts): `waiting` names the tasks parked on a card, so their conversations show a
// needs-your-input marker wherever the person is, and `open` says whether anything could still park, which is
// what keeps the sidebar looking. Long tasks are for signed-in accounts; a guest, or a stack with no worker,
// has none.

export type WaitingTasksResponse = {
	waiting: { taskId: string; conversationId: string }[];
	open: number;
};

const NONE: WaitingTasksResponse = { waiting: [], open: 0 };

export const GET: RequestHandler = async ({ locals }) => {
	const userId = locals.user?._id?.toString();
	if (!userId || !longTasksAvailable()) return json(NONE);
	const started = Date.now();
	try {
		const live = await liveBackgroundTasksFor(userId);
		return json({
			waiting: live.filter((t) => t.state === "parked").map((t) => ({ taskId: t.id, conversationId: t.conversationId })),
			open: live.length,
		} satisfies WaitingTasksResponse);
	} catch (e) {
		// The sidebar keeps what it last showed and looks again on its next tick.
		logger.warn({ leg: "long-task", ms: Date.now() - started, err: e instanceof Error ? e.message : String(e) }, "[long-task] waiting-tasks read failed");
		return json({ error: "unavailable" }, { status: 503 });
	}
};
