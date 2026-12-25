/**
 * Where an Open WebUI address goes once its install was imported into Alpha: `/c/<chat id>` to the
 * conversation the chat became, `/s/<share id>` to the share link that kept its token.
 *
 * @remarks
 * A chat id belonged to one person, so it resolves only among the signed-in person's own rows, and only
 * to a conversation they still have; anyone else gets the same null an unknown id gets. A share link is
 * public by nature, so it resolves across owners, but only to a link the import itself wrote (a mapped
 * `share` row whose owner holds the live link), and the caller sends it on to `/r/<id>`, where Alpha's
 * own share rules decide what opens. Both reads are on primary keys.
 */
import { and, eq } from "drizzle-orm";
import { getDb } from "$lib/chat/server/db/client";
import { conversations, openWebUiImportIds, sharedConversations } from "$lib/chat/server/db/schema";
import { isShareToken } from "$lib/chat/server/share/sharedConversations";

/** Longest source id looked up; Open WebUI's ids are uuids, and anything far longer is not one. */
const MAX_SOURCE_ID = 128;

const plausible = (id: string) => id.length > 0 && id.length <= MAX_SOURCE_ID;

/** The conversation `userId`'s imported Open WebUI chat `chatId` became, or null when they have none. */
export async function importedConversationId(userId: string, chatId: string): Promise<string | null> {
	if (!plausible(chatId)) return null;
	const m = openWebUiImportIds;
	const [row] = await getDb()
		.select({ id: conversations.id })
		.from(m)
		.innerJoin(conversations, and(eq(conversations.id, m.alphaId), eq(conversations.userId, m.userId)))
		.where(and(eq(m.kind, "chat"), eq(m.userId, userId), eq(m.sourceId, chatId)))
		.limit(1);
	return row?.id ?? null;
}

/** The live Alpha share link an imported Open WebUI share `shareId` became, or null. */
export async function importedShareId(shareId: string): Promise<string | null> {
	if (!isShareToken(shareId)) return null;
	const m = openWebUiImportIds;
	const s = sharedConversations;
	const [row] = await getDb()
		.select({ id: s.id })
		.from(s)
		.innerJoin(m, and(eq(m.kind, "share"), eq(m.userId, s.userId), eq(m.sourceId, s.id), eq(m.alphaId, s.id)))
		.where(eq(s.id, shareId))
		.limit(1);
	return row?.id ?? null;
}
