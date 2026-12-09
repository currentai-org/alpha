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

/**
 * Idle time after which the daily sweep deletes a temporary chat its tab did not. A day, so a chat
 * still open in a tab is never swept from under its reader; with the sweep running daily, a chat
 * whose tab closed is gone within two days of its last turn, which is what the page says.
 */
export const TEMPORARY_IDLE_MS = 24 * 60 * 60 * 1000;

/** Delete every temporary chat idle for TEMPORARY_IDLE_MS. Returns how many went. */
export async function sweepTemporaryConversations(now: Date): Promise<number> {
	const cutoff = new Date(now.getTime() - TEMPORARY_IDLE_MS);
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
