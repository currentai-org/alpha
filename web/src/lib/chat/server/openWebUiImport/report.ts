/**
 * The import's parity report: per person, what the source held and what Alpha holds now.
 */

/**
 * Rows of one kind: each is stored (new, already there, or brought up to date) or skipped with a reason.
 * `updated` counts the stored rows a rerun changed because they were edited at the source; `kept` names
 * stored rows the source changed that Alpha kept as they are (edited or removed in Alpha too), with why.
 */
export interface Tally {
	in: number;
	stored: number;
	updated: number;
	skipped: { id: string; reason: string }[];
	kept: { id: string; reason: string }[];
}

const emptyTally = (): Tally => ({ in: 0, stored: 0, updated: 0, skipped: [], kept: [] });
const tallied = (t: Tally) => t.in === t.stored + t.skipped.length;
export interface UserReport {
	/** The Open WebUI user id. */
	sourceId: string;
	email: string;
	/** Whether Open WebUI stored a subject id for the chosen provider. */
	subjectId: boolean;
	account: string;
	accountNote: string | null;
	conversations: {
		in: number;
		imported: number;
		updated: number;
		unchanged: number;
		skipped: { id: string; reason: string }[];
	};
	messages: { in: number; skipped: number; stored: number };
	/** Chats longer than one conversation holds, each written as `parts` consecutive conversations. Not a skip:
	 *  every message is in one of them. */
	split: { id: string; parts: number }[];
	messageSkips: { chatId: string; messageId: string; reason: string }[];
	/** Files a message carried that it holds no reference to. The message itself imported; this is not a parity failure. */
	attachmentSkips: { chatId: string; messageId: string; fileId: string; reason: string }[];
	/** Uploaded files: each is imported, already stored (unchanged), or skipped with a reason. */
	files: {
		in: number;
		imported: number;
		unchanged: number;
		skipped: { id: string; reason: string }[];
		/** Text sidecars written this run. */
		sidecars: number;
		/** Files stored without a sidecar, and why. Not a parity failure: the file itself is there. */
		sidecarNotes: { id: string; reason: string }[];
	};
	/** The person's tag rows: each is stored (new or already there) or skipped with a reason. */
	tags: Tally;
	/** Chat folders, copied under their own ids. */
	folders: Tally;
	/** Open WebUI memories, each a memory note in Settings → Memory. */
	memories: Tally;
	/** Notes, each a Markdown file in the person's files. */
	notes: Tally;
	/** Share links, each keeping its token so the old link can be sent on. */
	shares: Tally;
	droppedBlocks: number;
	parityFailures: string[];
	/** Set when this run gave an account that was already in Alpha its Open WebUI user id. With
	 *  MODEL_GATEWAY_SENDS_USER on, the model gateway counts the person under `to` from now on, and the spend it
	 *  counted under `from` stays there: carry their budget over at the gateway. */
	gatewayIdChanged?: { from: string; to: string };
	/** Why this person's chats were refused rather than written, while this deployment seals history and
	 *  they have no history key. Each refused chat is also in `conversations.skipped`. */
	sealRefused?: string;
}

export interface ImportReport {
	revision: string;
	dryRun: boolean;
	users: UserReport[];
	/** Share links are off on this deployment, so a link the import brought opens nothing yet. */
	shareLinksOff?: boolean;
}

/** In equals out: every conversation and message is stored, unchanged, or skipped with a reason. */
export function userParity(u: UserReport): boolean {
	const c = u.conversations;
	return (
		c.in === c.imported + c.updated + c.unchanged + c.skipped.length &&
		u.messages.in === u.messages.skipped + u.messages.stored &&
		u.files.in === u.files.imported + u.files.unchanged + u.files.skipped.length &&
		[u.tags, u.folders, u.memories, u.notes, u.shares].every(tallied) &&
		u.parityFailures.length === 0
	);
}

export const reportParity = (r: ImportReport): boolean => r.users.every(userParity);

/** Whether any person's chats were refused for want of a history key to seal them to. */
export const reportSealRefused = (r: ImportReport): boolean => r.users.some((u) => u.sealRefused);

export function formatReport(r: ImportReport): string {
	const out: string[] = [`Open WebUI revision ${r.revision}${r.dryRun ? " (dry run: nothing was written)" : ""}`, ""];
	for (const u of r.users) {
		const c = u.conversations;
		out.push(`${u.email || u.sourceId}  [${u.account}${u.subjectId ? ", subject id" : ", no subject id"}]  ${userParity(u) ? "PARITY" : "MISMATCH"}`);
		out.push(
			`  conversations: ${c.in} in, ${c.imported} imported, ${c.updated} updated, ${c.unchanged} unchanged, ${c.skipped.length} skipped`
		);
		out.push(`  messages:      ${u.messages.in} in, ${u.messages.stored} stored, ${u.messages.skipped} skipped`);
		if (u.files.in) {
			out.push(
				`  files:         ${u.files.in} in, ${u.files.imported} imported, ${u.files.unchanged} unchanged, ${u.files.skipped.length} skipped, ${u.files.sidecars} text sidecars written`
			);
		}
		for (const [label, , t] of tallies(u)) {
			if (t.in) out.push(`  ${`${label}:`.padEnd(14)} ${t.in} in, ${t.stored} stored, ${t.updated} updated, ${t.skipped.length} skipped`);
		}
		if (u.gatewayIdChanged) {
			out.push(
				`  gateway id:    ${u.gatewayIdChanged.from} -> ${u.gatewayIdChanged.to} (the model gateway counts this person under the new id from now on; carry their budget over)`
			);
		}
		if (u.sealRefused) out.push(`  REFUSED: chats not imported: ${u.sealRefused}`);
		if (u.droppedBlocks) out.push(`  ${u.droppedBlocks} non-text content blocks were left out of message text`);
		for (const s of c.skipped) out.push(`  skipped conversation ${s.id}: ${s.reason}`);
		for (const s of u.split) out.push(`  conversation ${s.id} arrived as ${s.parts} conversations, its parts in order: it has more messages than one holds`);
		for (const s of u.messageSkips) out.push(`  skipped message ${s.messageId} (chat ${s.chatId}): ${s.reason}`);
		for (const s of u.attachmentSkips) out.push(`  message ${s.messageId} (chat ${s.chatId}) imported without file ${s.fileId}: ${s.reason}`);
		for (const s of u.files.skipped) out.push(`  skipped file ${s.id}: ${s.reason}`);
		for (const [, one, t] of tallies(u)) for (const s of t.skipped) out.push(`  skipped ${one} ${s.id}: ${s.reason}`);
		for (const [, one, t] of tallies(u)) for (const s of t.kept) out.push(`  kept Alpha's ${one} ${s.id}: ${s.reason}`);
		for (const s of u.files.sidecarNotes) out.push(`  file ${s.id} stored without a text sidecar: ${s.reason}`);
		for (const f of u.parityFailures) out.push(`  parity failure ${f}`);
	}
	const sum = (pick: (u: UserReport) => number) => r.users.reduce((n, u) => n + pick(u), 0);
	out.push(
		"",
		`total: ${r.users.length} users, ${sum((u) => u.conversations.in)} conversations in, ${sum((u) => u.conversations.imported + u.conversations.updated + u.conversations.unchanged)} present, ${sum((u) => u.messages.in)} messages in, ${sum((u) => u.messages.stored)} stored, ${sum((u) => u.files.in)} files in, ${sum((u) => u.files.imported + u.files.unchanged)} present`,
		reportParity(r) ? "parity: OK" : "parity: MISMATCH",
		...(reportSealRefused(r) ? ["sealing: REFUSED for the people marked above; nothing of theirs was written"] : []),
		`folders, memories, notes, shares: ${kindTotals(r)}`,
		...shareLinksNote(r),
		...gatewayIdNote(r),
		"not imported by this version: knowledge, models"
	);
	return out.join("\n");
}

/** Said when the run brought share links that this deployment does not serve yet. */
function shareLinksNote(r: ImportReport): string[] {
	const links = r.users.reduce((n, u) => n + u.shares.stored, 0);
	if (!r.shareLinksOff || !links) return [];
	return [
		`share links: ${links} brought across, but share links are off here, so each one opens nothing until they are turned on: set ALPHA_FLAGS=+share-links`,
	];
}

/** Said when accounts already in Alpha now reach the model gateway under their Open WebUI user id. */
function gatewayIdNote(r: ImportReport): string[] {
	const changed = r.users.filter((u) => u.gatewayIdChanged).length;
	if (!changed) return [];
	return [
		`gateway ids: ${changed} account(s) already in Alpha now reach the model gateway under their Open WebUI user id (marked "gateway id" above); with MODEL_GATEWAY_SENDS_USER on, their spend so far stays under the old id`,
	];
}

/** A report for one Open WebUI user with every count at zero. */
export function emptyUserReport(sourceId: string, email: string): UserReport {
	return {
		sourceId,
		email,
		subjectId: false,
		account: "none",
		accountNote: null,
		conversations: { in: 0, imported: 0, updated: 0, unchanged: 0, skipped: [] },
		messages: { in: 0, skipped: 0, stored: 0 },
		split: [],
		messageSkips: [],
		attachmentSkips: [],
		files: { in: 0, imported: 0, unchanged: 0, skipped: [], sidecars: 0, sidecarNotes: [] },
		tags: emptyTally(),
		folders: emptyTally(),
		memories: emptyTally(),
		notes: emptyTally(),
		shares: emptyTally(),
		droppedBlocks: 0,
		parityFailures: [],
	};
}

/** The tallied kinds, by the label the report prints. */
function tallies(u: UserReport): [label: string, one: string, t: Tally][] {
	return [
		["tags", "tag", u.tags],
		["folders", "folder", u.folders],
		["memories", "memory", u.memories],
		["notes", "note", u.notes],
		["shares", "share", u.shares],
	];
}

/** Each of the four kinds summed over every person, "<in> in, <stored> stored", in the order the line names them. */
function kindTotals(r: ImportReport): string {
	const pick = (k: "folders" | "memories" | "notes" | "shares") =>
		`${r.users.reduce((n, u) => n + u[k].in, 0)} in, ${r.users.reduce((n, u) => n + u[k].stored, 0)} stored`;
	return (["folders", "memories", "notes", "shares"] as const).map(pick).join("; ");
}
