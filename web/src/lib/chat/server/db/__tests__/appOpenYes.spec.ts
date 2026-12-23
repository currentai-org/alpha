// The yes a person gives before an app's pill runs a tool that may change something, on real Postgres.
import { afterEach, describe, expect, it } from "vitest";
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { CONFIRM_WINDOW_MS, dbConfirmStore, takeAppOpenYes } from "$lib/chat/server/mcp/confirm";
import { submitElicitationAnswer } from "$lib/chat/server/mcp/elicitation";

const conv = new ObjectId();
const call = { server: "notes", tool: "change" };
const ask = (kind: "confirm" | "open-app" = "open-app") => dbConfirmStore(conv, kind).open({ ...call, args: {}, message: "run change on notes" });
const answer = (elicitationId: string, action: "accept" | "decline") => submitElicitationAnswer({ elicitationId, conversationId: conv, action });

afterEach(async () => {
	await collections.mcpElicitations.deleteMany({ conversationId: conv });
});

describe("one yes to open an app", () => {
	it("covers one call, even when two arrive together", async () => {
		const id = await ask();
		await answer(id, "accept");
		const both = await Promise.all([takeAppOpenYes(id, conv, call), takeAppOpenYes(id, conv, call)]);
		expect(both.filter(Boolean)).toHaveLength(1);
		expect(await takeAppOpenYes(id, conv, call)).toBe(false);
	});
	it("is nothing while unanswered, or when the answer was no", async () => {
		const id = await ask();
		expect(await takeAppOpenYes(id, conv, call)).toBe(false);
		await answer(id, "decline");
		expect(await takeAppOpenYes(id, conv, call)).toBe(false);
	});
	it("covers only the tool, server and chat it was asked for", async () => {
		const id = await ask();
		await answer(id, "accept");
		expect(await takeAppOpenYes(id, conv, { ...call, tool: "delete" })).toBe(false);
		expect(await takeAppOpenYes(id, conv, { ...call, server: "mail" })).toBe(false);
		expect(await takeAppOpenYes(id, new ObjectId(), call)).toBe(false);
	});
	it("runs out with the card's window", async () => {
		const id = await ask();
		await answer(id, "accept");
		expect(await takeAppOpenYes(id, conv, call, Date.now() + CONFIRM_WINDOW_MS + 1_000)).toBe(false);
	});
	it("cannot be a yes given to a chat turn's own card", async () => {
		const id = await ask("confirm");
		await answer(id, "accept");
		expect(await takeAppOpenYes(id, conv, call)).toBe(false);
	});
});
