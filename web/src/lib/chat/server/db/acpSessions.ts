// Which sessions with an outside agent belong to whom (schema.ts's `acp_sessions`). Every read and
// write is scoped to one owner, so holding a session id is never enough to reach it.
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "./client";
import { newId } from "./ids";
import { acpSessions, type AcpSessionRow } from "./schema";

export type { AcpSessionRow };

const LISTED = 200;
const owned = (userId: string, agent: string, sessionId: string) =>
	and(eq(acpSessions.userId, userId), eq(acpSessions.agent, agent), eq(acpSessions.sessionId, sessionId));

export async function listAcpSessions(userId: string, agent: string): Promise<AcpSessionRow[]> {
	return getDb()
		.select()
		.from(acpSessions)
		.where(and(eq(acpSessions.userId, userId), eq(acpSessions.agent, agent)))
		.orderBy(desc(acpSessions.updatedAt))
		.limit(LISTED);
}

export async function getAcpSession(userId: string, agent: string, sessionId: string): Promise<AcpSessionRow | null> {
	const [row] = await getDb().select().from(acpSessions).where(owned(userId, agent, sessionId)).limit(1);
	return row ?? null;
}

/** Records a new session as this person's. False when the agent gave out an id someone already holds. */
export async function claimAcpSession(input: { userId: string; agent: string; sessionId: string; sharedServers: string[] }): Promise<boolean> {
	const rows = await getDb()
		.insert(acpSessions)
		.values({ ...input, id: newId() })
		.onConflictDoNothing()
		.returning({ id: acpSessions.id });
	return rows.length > 0;
}

export async function touchAcpSession(userId: string, agent: string, sessionId: string, title?: string): Promise<void> {
	await getDb()
		.update(acpSessions)
		.set({ updatedAt: new Date(), ...(title === undefined ? {} : { title }) })
		.where(owned(userId, agent, sessionId));
}

export async function deleteAcpSession(userId: string, agent: string, sessionId: string): Promise<void> {
	await getDb().delete(acpSessions).where(owned(userId, agent, sessionId));
}
