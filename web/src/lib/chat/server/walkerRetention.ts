/**
 * Walker retention: the accounts an operator's automated walks sign in as pile up a conversation per
 * walk, and a long sidebar slows every later walk. The daily cleanup keeps each listed account's newest
 * conversations and deletes the rest.
 *
 * The accounts are listed in the `config` table, never in code or env, so no address or id is in the
 * repo and turning it on needs no deploy:
 *
 *     key "walker-retention", value '{"userIds": ["<users.id>", …], "keep": 10}'
 *
 * The value is JSON text, as every `config` value is a string. With no row, a row that does not parse,
 * or one naming no account, the step does nothing. A conversation updated in the last
 * two hours is never deleted, so a walk in progress keeps its chat. Deletes go through
 * deleteConversationsCascade, so files, share links and agent sessions go with each conversation and
 * safety reports are detached and kept.
 */
import { eq, sql } from "drizzle-orm";
import { getDb } from "./db/client";
import * as schema from "./db/schema";
import { collections } from "./database";
import { deleteConversationsCascade } from "./db/deleteConversations";

export const WALKER_RETENTION_KEY = "walker-retention";
const DEFAULT_KEEP = 10;
const IDLE_MS = 2 * 60 * 60 * 1000;

export type WalkerRetentionReport =
	| { mode: "off" }
	| { mode: "trimmed"; accounts: number; deleted: number; failed: number };

type Settings = { userIds: string[]; keep: number };

async function readSettings(): Promise<Settings | null> {
	const row = await collections.config.findOne({ key: WALKER_RETENTION_KEY });
	if (!row?.value) return null;
	let value: { userIds?: unknown; keep?: unknown };
	try {
		value = JSON.parse(row.value) ?? {};
	} catch {
		return null;
	}
	const listed: unknown[] = Array.isArray(value.userIds) ? value.userIds : [];
	const userIds = listed.filter((id): id is string => typeof id === "string" && id.length > 0);
	if (userIds.length === 0) return null;
	const keep = typeof value.keep === "number" && Number.isInteger(value.keep) && value.keep >= 0 ? value.keep : DEFAULT_KEEP;
	return { userIds, keep };
}

/** Delete each listed account's conversations beyond its newest `keep`, skipping any updated in the last two hours. */
export async function trimWalkerConversations(now: Date = new Date()): Promise<WalkerRetentionReport> {
	const settings = await readSettings();
	if (!settings) return { mode: "off" };
	const c = schema.conversations;
	const idleBefore = new Date(now.getTime() - IDLE_MS);
	let deleted = 0;
	let failed = 0;
	for (const userId of settings.userIds) {
		// The newest `keep` by updatedAt stay; of the rest, only those idle two hours go.
		const older = await getDb()
			.select({ id: c.id, updatedAt: c.updatedAt })
			.from(c)
			.where(eq(c.userId, userId))
			.orderBy(sql`${c.updatedAt} desc nulls last`)
			.offset(settings.keep);
		const ids = older.filter((r) => r.updatedAt && r.updatedAt < idleBefore).map((r) => r.id);
		if (ids.length === 0) continue;
		try {
			deleted += await deleteConversationsCascade(ids, userId);
		} catch {
			failed += ids.length;
		}
	}
	return { mode: "trimmed", accounts: settings.userIds.length, deleted, failed };
}
