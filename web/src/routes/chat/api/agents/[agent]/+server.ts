// What the Agents page asks of one agent. Every session named here is checked against its owner first,
// so an id from somewhere else reaches nothing.
import { error, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { AgentPart, AgentSessionSummary } from "$lib/chat/acp/types";
import { base64Bytes, CHAT_ATTACHMENTS_MAX_BYTES, CHAT_ATTACHMENTS_MAX_COUNT } from "$lib/chat/constants/uploadLimits";
import { requireAgent, serversToShare } from "$lib/chat/server/acp/access";
import { AgentError, type AgentErrorCode, type AgentLink } from "$lib/chat/server/acp/connection";
import { linkFor } from "$lib/chat/server/acp/manager";
import { promptRefusal, type OutgoingImage } from "$lib/chat/server/acp/screen";
import { json } from "$lib/chat/server/api/utils/json";
import { enforceRequestRateLimits } from "$lib/chat/server/chat/rateLimit";
import { claimAcpSession, deleteAcpSession, getAcpSession, listAcpSessions, touchAcpSession } from "$lib/chat/server/db/acpSessions";

const MAX_TEXT = 200_000;
const id = z.string().min(1).max(500);
const inSession = { sessionId: id };

const attachment = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("image"),
		name: z.string().max(300),
		mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
		data: z.base64().max(base64Bytes(CHAT_ATTACHMENTS_MAX_BYTES)),
	}),
	z.object({ kind: z.literal("text"), name: z.string().max(300), text: z.string().max(MAX_TEXT) }),
]);

const answerValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
const inputAnswer = z.discriminatedUnion("action", [
	z.object({ action: z.literal("accept"), content: z.record(z.string(), answerValue).optional() }),
	z.object({ action: z.literal("decline") }),
	z.object({ action: z.literal("cancel") }),
]);

const operation = z.discriminatedUnion("op", [
	z.object({ op: z.literal("sessions") }),
	z.object({ op: z.literal("authenticate"), methodId: id }),
	z.object({ op: z.literal("signOut") }),
	z.object({ op: z.literal("new"), share: z.array(z.string().max(24)).max(20) }),
	z.object({ op: z.literal("open"), ...inSession }),
	z.object({ op: z.literal("prompt"), ...inSession, text: z.string().max(MAX_TEXT), attachments: z.array(attachment).max(CHAT_ATTACHMENTS_MAX_COUNT) }),
	z.object({ op: z.literal("cancel"), ...inSession }),
	z.object({ op: z.literal("permission"), ...inSession, id, optionId: id }),
	z.object({ op: z.literal("input"), sessionId: id.nullable(), id, answer: inputAnswer }),
	z.object({ op: z.literal("option"), ...inSession, id, value: z.union([z.string().max(500), z.boolean()]) }),
	z.object({ op: z.literal("rename"), ...inSession, title: z.string().trim().min(1).max(200) }),
	z.object({ op: z.literal("delete"), ...inSession }),
]);
type Operation = z.infer<typeof operation>;
type Prompt = Extract<Operation, { op: "prompt" }>;

const STATUS: Record<AgentErrorCode, number> = {
	auth_required: 401,
	busy: 409,
	unknown_session: 404,
	unsupported: 400,
	bad_answer: 400,
	closed: 503,
	failed: 502,
};

async function sessionsOf(link: AgentLink, userId: string, agent: string): Promise<AgentSessionSummary[]> {
	const rows = await listAcpSessions(userId, agent);
	// The agent's list only adds its titles and dates. A session it no longer names still shows, so the
	// person can see it and remove it.
	const listed = await link.listed(new Set(rows.map((r) => r.sessionId))).catch(() => null);
	return rows.map((r) => {
		const live = link.view(r.sessionId);
		const known = listed?.get(r.sessionId);
		return {
			id: r.sessionId,
			title: live?.title ?? known?.title ?? r.title,
			updatedAt: known?.updatedAt ?? r.updatedAt.toISOString(),
			live: Boolean(live),
			canOpen: Boolean(live) || link.info.can.history,
		};
	});
}

async function sendPrompt(link: AgentLink, op: Prompt, who: { userId: string; agent: string }): Promise<void> {
	if (!op.text.trim() && !op.attachments.length) error(400, "Write a message first.");
	const images: OutgoingImage[] = [];
	const files: { name: string; text: string }[] = [];
	for (const a of op.attachments) {
		if (a.kind === "image") images.push({ name: a.name, mimeType: a.mimeType, bytes: Buffer.from(a.data, "base64") });
		else files.push(a);
	}
	if (images.length && !link.info.can.image) error(400, "This agent does not take pictures.");
	const refused = await promptRefusal({
		text: [op.text, ...files.map((f) => f.text)].join("\n\n"),
		images,
		userId: who.userId,
		sessionId: op.sessionId,
	});
	if (refused) error(422, refused);

	const blocks: ContentBlock[] = [];
	const shown: AgentPart[] = [];
	if (op.text.trim()) {
		blocks.push({ type: "text", text: op.text });
		shown.push({ kind: "text", text: op.text });
	}
	for (const f of files) {
		// The file's name is all the agent learns of where it came from.
		const uri = `attachment:///${encodeURIComponent(f.name)}`;
		// An agent that takes no embedded files still has to take text, so it gets the same words that way.
		if (link.info.can.files) blocks.push({ type: "resource", resource: { uri, mimeType: "text/plain", text: f.text } });
		else blocks.push({ type: "text", text: `Attached file ${f.name}:\n\n${f.text}` });
		shown.push({ kind: "file", uri: f.name, text: f.text });
	}
	for (const i of images) {
		const data = i.bytes.toString("base64");
		blocks.push({ type: "image", mimeType: i.mimeType, data });
		shown.push({ kind: "image", mimeType: i.mimeType, data });
	}
	link.prompt(op.sessionId, blocks, shown);
	const title = link.view(op.sessionId)?.title ?? op.text.trim().split("\n")[0].slice(0, 80);
	const row = await getAcpSession(who.userId, who.agent, op.sessionId);
	await touchAcpSession(who.userId, who.agent, op.sessionId, row?.title ? undefined : title || undefined);
}

async function run(link: AgentLink, op: Operation, who: { userId: string; agent: string }): Promise<unknown> {
	switch (op.op) {
		case "sessions":
			return { sessions: await sessionsOf(link, who.userId, who.agent) };
		case "authenticate":
			return link.authenticate(op.methodId);
		case "signOut":
			return link.signOut();
		case "new": {
			const share = link.info.can.mcpHttp ? op.share : [];
			const sessionId = await link.newSession(await serversToShare(who.userId, share));
			if (!(await claimAcpSession({ ...who, sessionId, sharedServers: share }))) {
				throw new AgentError("failed", "The agent gave this session an id that is already in use.");
			}
			return { sessionId };
		}
		case "open": {
			const row = await getAcpSession(who.userId, who.agent, op.sessionId);
			return link.openSession(op.sessionId, await serversToShare(who.userId, link.info.can.mcpHttp ? (row?.sharedServers ?? []) : []));
		}
		case "prompt":
			return sendPrompt(link, op, who);
		case "cancel":
			return link.cancel(op.sessionId);
		case "permission":
			return link.answerPermission(op.sessionId, op.id, op.optionId);
		case "input":
			return link.answerInput(op.sessionId, op.id, op.answer);
		case "option":
			return link.setOption(op.sessionId, op.id, op.value);
		case "rename":
			await link.rename(op.sessionId, op.title);
			return touchAcpSession(who.userId, who.agent, op.sessionId, op.title);
		case "delete": {
			const agentDeleted = await link.remove(op.sessionId);
			await deleteAcpSession(who.userId, who.agent, op.sessionId);
			return { agentDeleted };
		}
	}
}

export const POST: RequestHandler = async ({ locals, params, request, getClientAddress }) => {
	const { userId, agent, managesSignIn } = requireAgent(locals, params.agent ?? "");
	// A form or plain-text post can come from another site without a preflight; JSON cannot.
	if (!request.headers.get("content-type")?.startsWith("application/json")) error(415, "Send JSON.");
	const parsed = operation.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "That request is not one Alpha understands.");
	const op = parsed.data;
	if ((op.op === "authenticate" || op.op === "signOut") && !managesSignIn) error(403, "Only an admin can sign this agent in or out.");
	const who = { userId, agent: agent.name };
	if ("sessionId" in op && op.sessionId !== null && !(await getAcpSession(userId, agent.name, op.sessionId))) error(404, "No such session");
	if (op.op === "prompt") await enforceRequestRateLimits({ userId, clientAddress: getClientAddress() });
	try {
		return json((await run(await linkFor(userId, agent), op, who)) ?? {});
	} catch (e) {
		if (!(e instanceof AgentError)) throw e;
		return json({ message: e.message, code: e.code }, { status: STATUS[e.code] });
	}
};
