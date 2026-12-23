// Asking the person before an MCP tool that may change something runs.
//
// The question is a row in mcpElicitations, the same durable table and answer route the 2026-era
// elicitation flow uses: POST /chat/conversation/{id}/elicitation with accept or decline,
// ownership-checked and compare-and-set on `status: "pending"`. The turn that asked polls the row, so
// the answer can arrive on any instance. A form with no fields is a yes/no question.
//
// The turn's total generation cap stands still while the card is open (ScreenAwareDeadline),
// so the person gets time to read it. Running out of time is still a "no": nothing changes unless the
// person said yes.
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { canonicalJson } from "./canonicalJson";

/** How long the person has to answer. An ordinary turn has about 110s of room under MAX_SAFE for its
 *  waits (deadlineLadder.ts), so 90s fits with the input screen's usual second or two beside it. */
export const CONFIRM_WINDOW_MS = 90_000;
const POLL_MS = 500;

export type ConfirmDecision = "allow" | "deny" | "timeout";

/** The storage the wait needs. The database by default; a fake in tests. */
export interface ConfirmStore {
	open(req: { server: string; tool: string; args: Record<string, unknown>; message: string }): Promise<string>;
	/** "accept" | "decline" | "cancel" once answered, undefined while still pending. */
	read(id: string): Promise<string | undefined>;
	/** Closes a still-pending question as cancelled. False when the person answered first. */
	expire(id: string): Promise<boolean>;
}

/** What asked, when it was not a turn: a person opening an app, or an app calling a tool of its own server. A yes
 *  to one is never a yes to another. */
export const OPEN_APP = "open-app";
export const APP_CALL = "app-call";
export type AppAsk = typeof OPEN_APP | typeof APP_CALL;

/** One call, as the person is shown it. */
export interface AppCall {
	server: string;
	tool: string;
	args: Record<string, unknown>;
}

export function dbConfirmStore(
	conversationId: ObjectId,
	inputKey: "confirm" | AppAsk = "confirm"
): ConfirmStore {
	return {
		async open({ server, tool, args, message }) {
			const now = new Date();
			const inserted = await collections.mcpElicitations.insertOne({
				conversationId,
				status: "pending",
				request: { server, mode: "form", message, fields: [] },
				pending: { server, tool, args, inputKey },
				createdAt: now,
				updatedAt: now,
			});
			return inserted.insertedId.toHexString();
		},
		async read(id) {
			const doc = await collections.mcpElicitations.findOne({ _id: new ObjectId(id), conversationId });
			return doc && doc.status !== "pending" ? (doc.action ?? "cancel") : undefined;
		},
		async expire(id) {
			const res = await collections.mcpElicitations.updateOne(
				{ _id: new ObjectId(id), conversationId, status: "pending" },
				{ $set: { status: "resolved", action: "cancel", resolvedAt: new Date(), updatedAt: new Date() } }
			);
			return res.matchedCount > 0;
		},
	};
}

/**
 * Opens the question an app's own call waits on, or null while this chat has another of them open: an app that
 * polls must not stack cards. Checked again once the row is in, so of two that arrive together none or one stays.
 */
export async function openAppCallCard(
	conversationId: ObjectId,
	req: AppCall & { message: string },
	now = Date.now()
): Promise<string | null> {
	const store = dbConfirmStore(conversationId, APP_CALL);
	const another = async (mine?: string) =>
		(await collections.mcpElicitations.find({ conversationId, status: "pending" }).toArray()).some(
			(d) =>
				d.pending.inputKey === APP_CALL &&
				(d as { _id?: ObjectId })._id?.toHexString() !== mine &&
				now - d.createdAt.getTime() <= CONFIRM_WINDOW_MS
		);
	if (await another()) return null;
	const id = await store.open(req);
	if (!(await another(id))) return id;
	await store.expire(id);
	return null;
}

/**
 * Whether the person said yes to this very call and it has not been used: true once per yes, false after.
 * The row must be this conversation's, for the same kind of question, server, tool and arguments, and still
 * inside its window, so an old, borrowed or altered yes starts nothing. It is read and marked used under one row
 * lock, so two clicks at once get one call.
 */
export async function takeAppYes(
	id: string,
	conversationId: ObjectId,
	kind: AppAsk,
	call: AppCall,
	now = Date.now()
): Promise<boolean> {
	if (!ObjectId.isValid(id)) return false;
	let taken = false;
	await collections.mcpElicitations.modifyOne({ _id: new ObjectId(id), conversationId }, (doc) => {
		taken =
			doc.status === "resolved" &&
			doc.action === "accept" &&
			doc.usedAt === undefined &&
			doc.pending.inputKey === kind &&
			doc.pending.server === call.server &&
			doc.pending.tool === call.tool &&
			canonicalJson(doc.pending.args) === canonicalJson(call.args) &&
			now - doc.createdAt.getTime() <= CONFIRM_WINDOW_MS;
		return taken ? { $set: { usedAt: new Date(now), updatedAt: new Date(now) } } : null;
	});
	return taken;
}

/**
 * Waits for the person's answer to `id`, until `deadlineAt`. Only an explicit accept is "allow". At the
 * deadline the row is closed as cancelled first, so a click that lands after the turn stopped waiting
 * is refused by the answer route instead of being recorded as a yes that never ran.
 */
export async function awaitConfirmation(
	store: ConfirmStore,
	id: string,
	deadlineAt: number,
	opts: { now?: () => number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {}
): Promise<ConfirmDecision> {
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	for (;;) {
		const action = await store.read(id);
		if (action !== undefined) return action === "accept" ? "allow" : "deny";
		if (opts.signal?.aborted || now() >= deadlineAt) {
			if (await store.expire(id)) return "timeout";
			const late = await store.read(id);
			return late === "accept" ? "allow" : "deny";
		}
		await sleep(Math.min(POLL_MS, Math.max(0, deadlineAt - now())));
	}
}
