// The checks a message passes before it leaves for an outside agent: the same text screen a chat turn
// gets, and for a picture the known-abuse list and the child-safety screen a stored one gets.
//
// What the agent writes back is not screened. It streams as it arrives, so a deployment that screens
// answers (OUTPUT_MODERATION) does not offer agents at all; see gate.ts.
import { childSafetyDeclineText, CONTENT_POLICY_DECLINE, reportCsamMatchToCoop } from "$lib/chat/server/moderation";
import { declineKind, logDeclineSafe, type SafetyEventKind } from "$lib/chat/server/db/safetyEvents";
import { textOnlyGuardInput } from "$lib/chat/server/guardScreenTypes";
import { resolveTurnPolicy } from "$lib/chat/server/guardGate";
import { runInputGate } from "$lib/chat/server/inputGate";
import { logger } from "$lib/chat/server/logger";
import { multimodalEnabled } from "$lib/chat/server/multimodalMode";
import { recordCsamMatch } from "$lib/chat/server/alerting";
import { csamScanAllowsUploads, scanRefuses, UPLOAD_NOT_SCANNED_MESSAGE } from "$lib/chat/server/storage/csamScan";
import { scanFileForCsam } from "$lib/chat/server/storage/embeddedImageScan";
import { ImageScreenBlockedError, screenStoredImages } from "$lib/chat/server/storage/uploadImageGuard";

export type OutgoingImage = { name: string; mimeType: string; bytes: Buffer };

const PICTURE_REFUSED = "That picture can't be sent.";

async function pictureRefusal(image: OutgoingImage, sessionId: string, userId: string): Promise<string | null> {
	if (!csamScanAllowsUploads()) return UPLOAD_NOT_SCANNED_MESSAGE;
	const blob = new Blob([new Uint8Array(image.bytes)], { type: image.mimeType });
	try {
		const scan = await scanFileForCsam(blob, image.name, "image");
		if (scanRefuses(scan)) {
			if (scan.status === "match") {
				const { bankName, bankContentId, distance } = scan;
				const details = { bankName, bankContentId, distance };
				await Promise.all([recordCsamMatch(userId, details, "refused"), reportCsamMatchToCoop({ reportedItemId: sessionId, ...details })]);
			}
			return PICTURE_REFUSED;
		}
		await screenStoredImages([image.bytes]);
		return null;
	} catch (e) {
		if (e instanceof ImageScreenBlockedError) return PICTURE_REFUSED;
		// The scanner or the screen did not answer, so nothing is known about the picture and it stays here.
		logger.error({ leg: "acp", err: e instanceof Error ? e.message : String(e) }, "[acp] a picture could not be checked");
		return UPLOAD_NOT_SCANNED_MESSAGE;
	}
}

/** Why this message may not be sent, in words for the person, or null when it may. */
export async function promptRefusal(input: { text: string; images: OutgoingImage[]; userId: string; sessionId: string }): Promise<string | null> {
	const { text, images, userId, sessionId } = input;
	if (images.length && !multimodalEnabled()) return "This Alpha does not accept pictures.";
	const refuse = (kind: SafetyEventKind, message: string, unscreened?: boolean, label?: string) => {
		logDeclineSafe({ kind: declineKind({ kind, unscreened }), userId, ...(label ? { label } : {}) });
		return message;
	};
	if (text.trim()) {
		const { useGuardPrimary } = await resolveTurnPolicy();
		const { childSafety, contentPolicy } = await runInputGate({ input: textOnlyGuardInput(text), userId, useGuardPrimary });
		if (childSafety.flagged) return refuse("child_safety", childSafetyDeclineText(childSafety), childSafety.unscreened, childSafety.category);
		if (contentPolicy.action !== "allow") return refuse("content_policy", CONTENT_POLICY_DECLINE, false, contentPolicy.category);
	}
	for (const image of images) {
		const refused = await pictureRefusal(image, sessionId, userId);
		if (refused) return refused === PICTURE_REFUSED ? refuse("child_safety", refused) : refused;
	}
	return null;
}
