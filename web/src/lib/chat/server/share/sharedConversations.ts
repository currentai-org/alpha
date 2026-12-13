/**
 * Read-only share links: create or refresh one for a conversation, list a person's links,
 * revoke one, and read one for the signed-out viewer at `/r/<id>`.
 *
 * Every write is keyed by the owner's shadow `users.id`, so nobody can refresh or revoke a link that
 * is not theirs; the viewer's read is keyed by the token alone, which is the whole point of a link.
 * Revoking deletes the row: a revoked snapshot is not kept.
 *
 * A link expires SHARE_LINK_DAYS after it was made or last refreshed. No column stores the date: it is
 * derived from `updatedAt`, so changing the setting moves every link's date. An expired link reads as one
 * that does not exist, to its owner and to a stranger, and the daily cleanup deletes its row.
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, lte } from "drizzle-orm";
import { config } from "$lib/chat/server/config";
import { getDb } from "../db/client";
import * as schema from "../db/schema";
import { buildShareSnapshot, parseShareSnapshot, type ShareSnapshot } from "./snapshot";
import type { Message } from "$lib/chat/types/Message";
import { SHARE_LINK_DAYS } from "../../../../../config/usageLimits";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The lifetime in days a SHARE_LINK_DAYS env value gives: unset, blank or invalid is the index's
 *  default, 0 means links never expire. */
export function shareLinkDaysFrom(raw: unknown): number {
	if (raw === undefined || raw === null || String(raw).trim() === "") return SHARE_LINK_DAYS;
	const n = Number(raw);
	// Past a hundred years it is a typo, and far enough past it is a date JavaScript cannot hold.
	return Number.isInteger(n) && n >= 0 && n <= 36_500 ? n : SHARE_LINK_DAYS;
}

function shareLinkMs(): number {
	return shareLinkDaysFrom(Reflect.get(config, "SHARE_LINK_DAYS")) * DAY_MS;
}

/** A link last refreshed at or before this moment has expired; null when links never expire. */
function expiryCutoff(now: Date): Date | null {
	const ms = shareLinkMs();
	return ms > 0 ? new Date(now.getTime() - ms) : null;
}

/** The condition a row meets while its link still opens; undefined, so no condition, when none expire. */
function stillOpen(now: Date) {
	const cutoff = expiryCutoff(now);
	return cutoff ? gt(schema.sharedConversations.updatedAt, cutoff) : undefined;
}

/** Whether a link last refreshed at `updatedAt` has stopped opening, its row deleted yet or not. */
export function shareLinkExpired(updatedAt: Date, now = new Date()): boolean {
	const cutoff = expiryCutoff(now);
	return cutoff !== null && updatedAt <= cutoff;
}

/** 18 random bytes, base64url: 24 characters and 144 bits, so a link cannot be guessed. */
export function newShareToken(): string {
	return randomBytes(18).toString("base64url");
}

/** A token we could have issued, or one an Open WebUI import carried (a uuid). Anything else is a 404
 *  without a query. */
export function isShareToken(id: string): boolean {
	return /^[A-Za-z0-9_-]{22,64}$/.test(id);
}

export interface ShareLinkSummary {
	id: string;
	conversationId: string;
	title: string;
	createdAt: Date;
	updatedAt: Date;
	/** When the link stops opening, or null where links never expire. */
	expiresAt: Date | null;
}

const summaryColumns = {
	id: schema.sharedConversations.id,
	conversationId: schema.sharedConversations.conversationId,
	title: schema.sharedConversations.title,
	createdAt: schema.sharedConversations.createdAt,
	updatedAt: schema.sharedConversations.updatedAt,
};

function withExpiry(row: Omit<ShareLinkSummary, "expiresAt">): ShareLinkSummary {
	const ms = shareLinkMs();
	return { ...row, expiresAt: ms > 0 ? new Date(row.updatedAt.getTime() + ms) : null };
}

interface ShareableConversation {
	_id: { toString(): string };
	title: string;
	model: string;
	rootMessageId?: string;
	messages: Message[];
}

/**
 * Shares `conversation` for its owner, or refreshes the snapshot on the link it already has (one link
 * per conversation, so a refresh keeps the URL people were sent) and restarts its lifetime. An expired
 * link is not revived: sharing again makes a new one, so an old URL never shows newer messages. The
 * caller has already checked the conversation belongs to `userId`.
 */
export async function shareConversation(
	userId: string,
	conversation: ShareableConversation,
	leafId: string | undefined,
	now: Date = new Date()
): Promise<ShareLinkSummary> {
	const snapshot = buildShareSnapshot(conversation, leafId);
	const cutoff = expiryCutoff(now);
	if (cutoff) {
		await getDb()
			.delete(schema.sharedConversations)
			.where(
				and(
					eq(schema.sharedConversations.userId, userId),
					eq(schema.sharedConversations.conversationId, conversation._id.toString()),
					lte(schema.sharedConversations.updatedAt, cutoff)
				)
			);
	}
	const [row] = await getDb()
		.insert(schema.sharedConversations)
		.values({
			id: newShareToken(),
			conversationId: conversation._id.toString(),
			userId,
			title: snapshot.title,
			doc: snapshot as unknown as Record<string, unknown>,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: schema.sharedConversations.conversationId,
			set: { title: snapshot.title, doc: snapshot as unknown as Record<string, unknown>, updatedAt: now },
			// A conversation id is the owner's, so this never fires across owners; the guard keeps it so.
			setWhere: eq(schema.sharedConversations.userId, userId),
		})
		.returning(summaryColumns);
	if (!row) throw new Error("share link was not written");
	return withExpiry(row);
}

/** The live link this owner has for one conversation, or null. */
export async function shareForConversation(
	userId: string,
	conversationId: string,
	now: Date = new Date()
): Promise<ShareLinkSummary | null> {
	const [row] = await getDb()
		.select(summaryColumns)
		.from(schema.sharedConversations)
		.where(
			and(
				eq(schema.sharedConversations.userId, userId),
				eq(schema.sharedConversations.conversationId, conversationId),
				stillOpen(now)
			)
		);
	return row ? withExpiry(row) : null;
}

/** Every live link this owner has, newest first. */
export async function listShares(userId: string, now: Date = new Date()): Promise<ShareLinkSummary[]> {
	const rows = await getDb()
		.select(summaryColumns)
		.from(schema.sharedConversations)
		.where(and(eq(schema.sharedConversations.userId, userId), stillOpen(now)))
		.orderBy(desc(schema.sharedConversations.createdAt));
	return rows.map(withExpiry);
}

/** Deletes every link past its lifetime, snapshot included. Returns how many went. */
export async function sweepExpiredShares(now: Date = new Date()): Promise<number> {
	const cutoff = expiryCutoff(now);
	if (!cutoff) return 0;
	const gone = await getDb()
		.delete(schema.sharedConversations)
		.where(lte(schema.sharedConversations.updatedAt, cutoff))
		.returning({ id: schema.sharedConversations.id });
	return gone.length;
}

/** Revokes one of this owner's links by token. True when a link went. */
export async function revokeShare(userId: string, id: string): Promise<boolean> {
	const gone = await getDb()
		.delete(schema.sharedConversations)
		.where(and(eq(schema.sharedConversations.userId, userId), eq(schema.sharedConversations.id, id)))
		.returning({ id: schema.sharedConversations.id });
	return gone.length > 0;
}

/** Revokes the link on one of this owner's conversations. True when a link went. */
export async function revokeShareForConversation(userId: string, conversationId: string): Promise<boolean> {
	const gone = await getDb()
		.delete(schema.sharedConversations)
		.where(
			and(
				eq(schema.sharedConversations.userId, userId),
				eq(schema.sharedConversations.conversationId, conversationId)
			)
		)
		.returning({ id: schema.sharedConversations.id });
	return gone.length > 0;
}

/** What the signed-out viewer may show for a token: the snapshot, or null for a link that does not
 *  exist, was revoked, has expired, or holds a snapshot shape this code does not read. */
export async function readSharedSnapshot(id: string, now: Date = new Date()): Promise<ShareSnapshot | null> {
	if (!isShareToken(id)) return null;
	const [row] = await getDb()
		.select({ doc: schema.sharedConversations.doc })
		.from(schema.sharedConversations)
		.where(and(eq(schema.sharedConversations.id, id), stillOpen(now)));
	return row ? parseShareSnapshot(row.doc) : null;
}
