/**
 * Temporary chats. A member can start a chat that is in no list, no search and no export. It is
 * stored while it is open, because a turn reads its conversation from the database, and it is deleted
 * two ways: the tab deletes it when the member leaves it, and the daily cleanup deletes any whose tab
 * never did (a crash, a closed laptop) once it has been idle for TEMPORARY_IDLE_MS. So a temporary
 * chat is deleted soon after, never "not saved", and the page says so.
 *
 * Deletion goes through deleteConversationsCascade, as every other delete does, so the chat's files,
 * share links and agent session go with it. A temporary chat cannot be shared (share/+server.ts).
 */
import { and, eq, lt } from "drizzle-orm";
import { getDb } from "./db/client";
import * as schema from "./db/schema";
import { deleteConversationsCascade } from "./db/deleteConversations";
import { demoMode } from "./demo";
import { logger } from "./logger";

/**
 * Idle time after which the daily sweep deletes a temporary chat its tab did not. A day, so a chat
 * still open in a tab is never swept from under its reader; with the sweep running daily, a chat
 * whose tab closed is gone within two days of its last turn, which is what the page says.
 */
export const TEMPORARY_IDLE_MS = 24 * 60 * 60 * 1000;

/**
 * The no-data demo's idle window (demo.ts): an hour, so a chat whose tab never deleted it is gone
 * within the hour after that, with the sweep running hourly (worker/schedules.ts, and vercel.json's cron
 * through routes/chat/api/temporary-sweep). A demo chat left open and idle for an hour is swept from
 * under its reader; the demo banner says chats don't last.
 */
export const DEMO_TEMPORARY_IDLE_MS = 60 * 60 * 1000;

/** The idle window this deployment sweeps temporary chats after. */
export function temporaryIdleMs(): number {
	return demoMode() ? DEMO_TEMPORARY_IDLE_MS : TEMPORARY_IDLE_MS;
}

/** Delete every temporary chat idle for longer than `idleMs`. Returns how many went. */
export async function sweepTemporaryConversations(now: Date, idleMs: number = temporaryIdleMs()): Promise<number> {
	const cutoff = new Date(now.getTime() - idleMs);
	const rows = await getDb()
		.select({ id: schema.conversations.id, userId: schema.conversations.userId, sessionId: schema.conversations.sessionId })
		.from(schema.conversations)
		.where(and(eq(schema.conversations.temporary, true), lt(schema.conversations.updatedAt, cutoff)));
	let deleted = 0;
	// One owner at a time: the cascade deletes each owner's bucket folder under that owner.
	for (const row of rows) {
		deleted += await deleteConversationsCascade([row.id], row.userId ?? undefined, row.userId ? undefined : (row.sessionId ?? undefined));
	}
	return deleted;
}

/** The worker's hourly run (worker/schedules.ts). Never throws, so a failed run leaves the next one in place. */
export async function runTemporarySweep(now: Date = new Date()): Promise<void> {
	try {
		const deleted = await sweepTemporaryConversations(now);
		logger.info({ deleted }, "[cleanup] temporary chat sweep finished");
	} catch (e) {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] temporary chat sweep failed");
	}
}
