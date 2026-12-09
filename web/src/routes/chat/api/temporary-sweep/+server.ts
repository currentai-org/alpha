/**
 * The hourly temporary-chat sweep (temporaryChat.ts), as a route: vercel.json's cron calls it every hour,
 * so the no-data demo (demo.ts) keeps its promise on a deployment with no worker. A deployment with a
 * worker also runs the same sweep from its queue (worker/schedules.ts); running both is harmless, since
 * the sweep deletes only chats already past their idle window.
 *
 * Auth: `Authorization: Bearer ${CRON_SECRET}`, which Vercel's cron sends
 * (https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs). It deletes rows, so it
 * refuses without it everywhere but `vite dev` (cronAuth.ts).
 */
import { type RequestHandler } from "@sveltejs/kit";
import { json } from "$lib/chat/server/api/utils/json";
import { cronAuthorized } from "$lib/chat/server/cronAuth";
import { sweepTemporaryConversations } from "$lib/chat/server/temporaryChat";

export const GET: RequestHandler = async ({ request }) => {
	if (!(await cronAuthorized(request))) {
		return json({ error: "unauthorized" }, { status: 401 });
	}
	return json({ ok: true, deleted: await sweepTemporaryConversations(new Date()) });
};
