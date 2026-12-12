/**
 * The daily TTL cleanup: expired guest conversations, guest files, safety records, pairings and the
 * rest of what db/cleanup.ts deletes. Two callers run it. The worker runs it from its queue once a day
 * (worker/schedules.ts), with no HTTP and no secret. A deployment with no worker can point a scheduler at
 * routes/chat/api/cleanup, which checks CRON_SECRET and then calls runDailyCleanup. Every step
 * deletes only what is already past its date, so a second run the same day deletes nothing more.
 */
import { cleanupExpired } from "$lib/chat/server/db/cleanup";
import { sweepUncollectedPairings } from "$lib/chat/server/managedInference/sweepUncollectedPairings";
import { sweepExpiredGuestFiles } from "$lib/chat/server/storage/custodialStorage";
import { RETENTION_MS } from "$lib/chat/constants/retention";
import { logger } from "$lib/chat/server/logger";
import { ensureFlagsPolled } from "$lib/chat/server/flags";
import {
	conversationExpiryEnabled,
	countExpiringConversations,
	sweepExpiredConversations,
} from "$lib/chat/server/conversationExpiry";
import { trimWalkerConversations } from "$lib/chat/server/walkerRetention";
import { sweepTemporaryConversations } from "$lib/chat/server/temporaryChat";
import { sweepExpiredShares } from "$lib/chat/server/share/sharedConversations";

/** One cleanup run, start to finish. Each step after the database cleanup is its own: a failure there
 *  is logged and reported, and the steps around it still run. */
export async function runDailyCleanup(now: Date = new Date()) {
	// Before cleanupExpired, which deletes the expired pairing rows this reads. Its own step
	// for the same reason as the guest files below: a failure is logged, and the rest still runs.
	const uncollectedPairings = await sweepUncollectedPairings().catch((e) => {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] uncollected pairing sweep failed");
		return { error: true as const };
	});
	if ("endpointsRemoved" in uncollectedPairings && uncollectedPairings.endpointsRemoved > 0) {
		logger.info(uncollectedPairings, "[cleanup] removed managed endpoints whose pairing was never collected");
	}
	// Conversation expiry reads a deployment flag; with it on, it deletes guest conversations
	// from their creation, and cleanupExpired's older guest sweep by `updatedAt` stands down.
	await ensureFlagsPolled();
	const expiryOn = conversationExpiryEnabled();
	const counts = await cleanupExpired(now, { guestConversations: !expiryOn });
	const total = Object.values(counts).reduce((a, b) => a + b, 0);
	logger.info({ counts, total }, "TTL cleanup");
	// Guest attachments in the bucket, 30 days from upload. Its own step, so a bucket failure
	// is logged and the database cleanup above still reports.
	const guestFiles = await sweepExpiredGuestFiles(RETENTION_MS, now).catch((e) => {
		logger.error({ err: e instanceof Error ? e.name : String(e) }, "[cleanup] guest file sweep failed");
		return { error: true as const };
	});
	if (guestFiles && "failed" in guestFiles && (guestFiles.failed || guestFiles.undated)) {
		logger.warn(guestFiles, "[cleanup] guest file sweep left files behind");
	}
	// Conversation expiry: every conversation and My files file past its date. Deletes only
	// with the `conversation-expiry` flag on for this deployment; with it off the run refuses and logs what
	// it WOULD delete, as counts by age, never an id or a title. Its own step, so a failure here leaves the
	// rest of the report intact.
	const conversationExpiry = await sweepExpiredConversations(now, () => expiryOn)
		.then(async (sweep) => ({ sweep, counts: await countExpiringConversations() }))
		.catch((e) => {
			logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] conversation expiry failed");
			return { error: true as const };
		});
	logger.info({ conversationExpiry }, "[cleanup] conversation expiry");
	// Walker accounts listed in the `config` table keep their newest conversations (walkerRetention.ts).
	// Off with no row. Its own step, so a failure here leaves the rest of the report intact.
	const walkerRetention = await trimWalkerConversations(now).catch((e) => {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] walker retention failed");
		return { error: true as const };
	});
	if (!("mode" in walkerRetention) || walkerRetention.mode !== "off") {
		logger.info({ walkerRetention }, "[cleanup] walker retention");
	}
	// Temporary chats their tab never deleted (temporaryChat.ts). Its own step, so a failure here leaves
	// the rest of the report intact.
	const temporaryChats = await sweepTemporaryConversations(now).catch((e) => {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] temporary chat sweep failed");
		return { error: true as const };
	});
	logger.info({ temporaryChats }, "[cleanup] temporary chats");
	// Share links past SHARE_LINK_DAYS: already refused when opened, so this deletes the stored copy. Its
	// own step, so a failure here leaves the rest of the report intact.
	const expiredShareLinks = await sweepExpiredShares(now).catch((e) => {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] share link sweep failed");
		return { error: true as const };
	});
	return { deleted: counts, total, guestFiles: guestFiles ?? null, uncollectedPairings, conversationExpiry, walkerRetention, temporaryChats, expiredShareLinks };
}

/** The worker's run and the in-process timer's: the same cleanup, then one line an operator can look
 *  for in the log to confirm it ran. Never throws, so a failed run leaves tomorrow's in place. */
export async function runScheduledCleanup(): Promise<void> {
	try {
		const report = await runDailyCleanup();
		logger.info(
			{
				total: report.total,
				// With the conversation-expiry flag off, cleanupExpired deletes guest conversations; with it on,
				// that sweep stands down and the expiry sweep deletes them (with signed-in ones), counted here.
				guestConversations: report.deleted.conversations,
				expiredConversations: "sweep" in report.conversationExpiry ? report.conversationExpiry.sweep.deleted : null,
				guestFilesDeleted: report.guestFiles && "deleted" in report.guestFiles ? report.guestFiles.deleted : null,
				shareLinksDeleted: typeof report.expiredShareLinks === "number" ? report.expiredShareLinks : null,
				walkerConversationsDeleted: "deleted" in report.walkerRetention ? report.walkerRetention.deleted : null,
			},
			"[cleanup] daily cleanup finished"
		);
	} catch (e) {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, "[cleanup] daily cleanup failed");
	}
}
