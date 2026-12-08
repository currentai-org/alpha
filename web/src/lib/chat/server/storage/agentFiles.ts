// Files a chat turn's sandbox calls wrote, screened and then stored with the conversation. A person's
// own attachment is screened in parseRequest before it reaches storeChatAttachments; a file the model
// wrote never passes through parseRequest, so it gets the same checks here: the type is read from the
// bytes, a PDF or office file is refused unopened where `document-attachments` is off, and anything
// that can hold a picture goes through the known-CSAM scan, failing closed. A refused file is left
// off the answer and the answer still goes out. A match is alerted and reported the way parseRequest
// reports one, against the conversation, and nothing is stored.
import { fileTypeFromBuffer } from "file-type";
import { logger } from "$lib/chat/server/logger";
import type { Conversation } from "$lib/chat/types/Conversation";
import type { MessageFile } from "$lib/chat/types/Message";
import { recordCsamMatch } from "$lib/chat/server/alerting";
import { reportCsamMatchToCoop } from "$lib/chat/server/moderation";
import { runInBackground } from "$lib/chat/server/vercelBackground";
import { documentAttachmentsEnabled } from "$lib/chat/server/documentAttachmentsGate";
import { csamScanAllowsUploads, type CsamScanResult } from "$lib/chat/server/storage/csamScan";
import { scanFileForCsam, scanTargetForMime } from "$lib/chat/server/storage/embeddedImageScan";
import { storeChatAttachments } from "$lib/chat/server/storage/attachmentsToCustodial";

/** Why a handed-back file was left off the answer; logged, never shown. */
export type AgentFileRefusal = "scanner-config" | "documents-off" | "unscannable" | "csam-match" | "explicit-image";

export type AgentFileScreenDeps = {
	scan?: (file: File, mime: string) => Promise<CsamScanResult>;
	scanAllowed?: () => boolean;
	documentsAllowed?: () => boolean;
	onMatch?: (conv: Conversation, match: Extract<CsamScanResult, { status: "match" }>) => void;
};

function reportMatch(conv: Conversation, match: Extract<CsamScanResult, { status: "match" }>): void {
	const details = { bankName: match.bankName, bankContentId: match.bankContentId, distance: match.distance };
	// In runInBackground for the reason parseRequest gives: a bare `void` can freeze with the response.
	void runInBackground(
		Promise.all([
			recordCsamMatch(conv.userId?.toString() ?? conv.sessionId ?? conv._id.toString(), details, "refused"),
			reportCsamMatchToCoop({ reportedItemId: conv._id.toString(), ...details }),
		])
	);
}

/** Why `file` must not be stored, or undefined when it may be. */
export async function screenAgentFile(
	conv: Conversation,
	file: File,
	deps: AgentFileScreenDeps = {}
): Promise<AgentFileRefusal | undefined> {
	// The type comes from the bytes, as in parseRequest: the name is whatever the model chose.
	const mime = (await fileTypeFromBuffer(await file.arrayBuffer()))?.mime ?? file.type;
	const target = scanTargetForMime(mime);
	if (target === null) return undefined;
	if (!(deps.scanAllowed ?? csamScanAllowsUploads)()) return "scanner-config";
	if ((target === "pdf" || target === "office") && !(deps.documentsAllowed ?? documentAttachmentsEnabled)()) {
		return "documents-off";
	}
	let result: CsamScanResult;
	try {
		result = await (deps.scan ?? ((f: File) => scanFileForCsam(f, f.name, target)))(file, mime);
	} catch {
		// The scanner did not answer, or the file could not be checked: nothing unchecked is stored.
		return "unscannable";
	}
	if (result.status === "match") {
		(deps.onMatch ?? reportMatch)(conv, result);
		return "csam-match";
	}
	// A classifier hit is refused like a match, but it is no known-CSAM hit, so nothing is reported.
	if (result.status === "explicit") return "explicit-image";
	return undefined;
}

/**
 * Screen each file, store the ones that pass, and return one entry per input file in order: its
 * reference, or undefined for a file that was refused. Sequential, so a turn that wrote twenty pictures
 * does not open twenty scans at once.
 */
export async function storeAgentFiles(
	conv: Conversation,
	files: File[],
	opts: { agentTurn?: string } = {},
	deps: AgentFileScreenDeps & { store?: typeof storeChatAttachments } = {}
): Promise<(MessageFile | undefined)[]> {
	const refused: (AgentFileRefusal | undefined)[] = [];
	for (const file of files) refused.push(await screenAgentFile(conv, file, deps));
	const kept = files.filter((_, i) => !refused[i]);
	const reasons = refused.filter(Boolean);
	if (reasons.length) {
		logger.warn({ leg: "sandbox-files", refused: reasons, kept: kept.length }, "[sandbox-files] files the turn wrote were refused by the upload screen");
	}
	const refs = kept.length
		? await (deps.store ?? storeChatAttachments)(
				conv,
				kept.map((file) => ({ file, paste: false })),
				opts.agentTurn ? { agentTurn: opts.agentTurn } : {}
			)
		: [];
	let next = 0;
	return refused.map((r) => (r ? undefined : refs[next++]));
}
