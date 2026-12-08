import { error, redirect } from "@sveltejs/kit";
import { base } from "$lib/chat/paths";
import { listUserSchedules } from "$lib/chat/server/db/userSchedules";
import { longTasksAvailable } from "$lib/chat/server/mcp/backgroundTaskKit";
import { sendOnlyBoss } from "$lib/chat/server/worker/longTaskQueue";
import { stopUserSchedule } from "$lib/chat/server/worker/userSchedules";
import type { Actions, PageServerLoad } from "./$types";

// Settings → Scheduled runs: the person's recurring runs (worker/userSchedules.ts), each with its last runs and
// a Stop. The same gate as the nav entry, so a visitor who has the URL anyway lands on Settings.
function owner(locals: App.Locals): string {
	const id = locals.user?._id?.toString();
	if (!id || !longTasksAvailable()) redirect(302, `${base}/settings`);
	return id;
}

export const load: PageServerLoad = async ({ locals }) => {
	const schedules = await listUserSchedules(owner(locals));
	return {
		schedules: schedules.map((s) => ({
			id: s.id,
			conversationId: s.conversationId,
			cron: s.cron,
			tz: s.tz,
			prompt: s.prompt,
			stoppedAt: s.stoppedAt?.toISOString() ?? null,
			createdAt: s.createdAt.toISOString(),
			lastSkip: s.lastSkippedAt ? { at: s.lastSkippedAt.toISOString(), reason: s.lastSkipReason } : null,
			runs: s.runs.map((r) => ({ taskId: r.taskId, state: r.state, at: r.createdAt.toISOString() })),
		})),
	};
};

export const actions: Actions = {
	stop: async ({ locals, request }) => {
		const userId = owner(locals);
		const id = (await request.formData()).get("id");
		if (typeof id !== "string" || !(await stopUserSchedule(await sendOnlyBoss(), id, userId))) error(404, "No such schedule");
		return { stopped: id };
	},
};
