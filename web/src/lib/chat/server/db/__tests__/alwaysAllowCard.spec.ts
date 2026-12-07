// "Always allow" on a confirmation card, on real Postgres: the yes goes through and the tool's choice in the
// person's settings becomes allow, the same `mcpToolPolicies` entry Settings → Connectors writes, keeping
// their other choices. A long task's own card sets nothing, since no choice governs that tool, and
// "always" is only ever a yes.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { dbConfirmStore } from "$lib/chat/server/mcp/confirm";
import { readMcpToolPolicies } from "$lib/chat/server/mcp/turnKit";
import { mcpToolPolicyFor } from "$lib/chat/mcpToolPolicy";
import { applySettingsUpdate } from "$lib/chat/server/api/utils/applySettingsUpdate";
import { POST as ANSWER } from "../../../../../routes/chat/conversation/[id]/elicitation/+server";

const owner = new ObjectId();
const conv = new ObjectId();
const locals = { user: { _id: owner }, sessionId: `${owner.toString()}-session` } as unknown as App.Locals;
const params = { id: conv.toString() };

async function answer(body: Record<string, unknown>): Promise<{ status: number; body?: Record<string, unknown> }> {
	const request = new Request(`http://localhost/conversation/${conv}/elicitation`, { method: "POST", body: JSON.stringify(body) });
	try {
		const res = await ANSWER({ request, locals, params } as never);
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	} catch (e) {
		return { status: (e as { status: number }).status };
	}
}

beforeEach(async () => {
	await collections.users.insertOne({ _id: owner, username: "owner", name: "Owner", createdAt: new Date(), updatedAt: new Date() } as never);
	await collections.conversations.insertOne({
		_id: conv,
		userId: owner,
		sessionId: locals.sessionId,
		title: "a long task",
		model: "m",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
});

afterEach(async () => {
	await collections.mcpElicitations.deleteMany({ conversationId: conv });
	await collections.settings.deleteMany({ userId: owner });
	await collections.conversations.deleteMany({ _id: conv });
	await collections.users.deleteMany({ _id: owner });
});

describe("always allow on a confirmation card", () => {
	it("runs this call and sets the tool to allow for later turns, keeping the person's other choices", async () => {
		await applySettingsUpdate(locals, { mcpToolPolicies: { sandbox__run_code: "ask", "notes__delete-note": "block" } });
		const card = await dbConfirmStore(conv).open({ server: "sandbox", tool: "run_code", args: { code: "print(1)" }, message: "run run_code on sandbox" });

		const res = await answer({ elicitationId: card, action: "accept", always: true });
		expect(res).toEqual({ status: 200, body: expect.objectContaining({ ok: true, always: true }) });
		expect(await collections.mcpElicitations.findOne({ _id: new ObjectId(card) }), "the call is allowed").toMatchObject({ action: "accept" });

		const policies = await readMcpToolPolicies(locals);
		expect(mcpToolPolicyFor(policies, "sandbox__run_code"), "the next turn's read").toBe("allow");
		expect(policies["notes__delete-note"], "another tool's choice is kept").toBe("block");

		// Set back to ask first on the settings page, the next turn asks again.
		await applySettingsUpdate(locals, { mcpToolPolicies: { ...policies, sandbox__run_code: "ask" } });
		expect(mcpToolPolicyFor(await readMcpToolPolicies(locals), "sandbox__run_code")).toBe("ask");
	});

	it("saves for a person with no settings yet", async () => {
		const card = await dbConfirmStore(conv).open({ server: "notes", tool: "add-note", args: {}, message: "run add-note on notes" });
		expect((await answer({ elicitationId: card, action: "accept", always: true })).body).toMatchObject({ always: true });
		expect(mcpToolPolicyFor(await readMcpToolPolicies(locals), "notes__add-note")).toBe("allow");
	});

	it("on a long task's own card, allows the task and sets nothing", async () => {
		const card = await dbConfirmStore(conv).open({ server: "worker", tool: "run_in_background", args: { task: "x" }, message: "run it" });
		const res = await answer({ elicitationId: card, action: "accept", always: true });
		expect(res).toEqual({ status: 200, body: expect.objectContaining({ ok: true, always: false }) });
		expect(await readMcpToolPolicies(locals)).toEqual({});
	});

	it("is only a yes: always with a no is refused and the card stays open", async () => {
		const card = await dbConfirmStore(conv).open({ server: "sandbox", tool: "run_code", args: {}, message: "run run_code on sandbox" });
		expect((await answer({ elicitationId: card, action: "decline", always: true })).status).toBe(400);
		expect(await collections.mcpElicitations.findOne({ _id: new ObjectId(card) })).toMatchObject({ status: "pending" });
		expect(await readMcpToolPolicies(locals)).toEqual({});
	});
});
