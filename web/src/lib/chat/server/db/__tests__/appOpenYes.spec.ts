// The yes a person gives before an app runs a tool that may change something, and their choices for each app, on
// real Postgres.
import { afterEach, describe, expect, it } from "vitest";
import { ObjectId } from "bson";
import { collections } from "$lib/chat/server/database";
import { APP_CALL, CONFIRM_WINDOW_MS, OPEN_APP, dbConfirmStore, openAppCallCard, takeAppYes } from "$lib/chat/server/mcp/confirm";
import { readMcpAppChoices, saveAppChoice } from "$lib/chat/server/mcp/apps/choices";
import { submitElicitationAnswer } from "$lib/chat/server/mcp/elicitation";

const conv = new ObjectId();
const call = { server: "notes", tool: "change", args: { path: "a.txt", at: { y: 2, x: 1 } } };
const ask = (kind: Parameters<typeof dbConfirmStore>[1] = OPEN_APP) => dbConfirmStore(conv, kind).open({ ...call, message: "run change on notes" });
const take = (id: string, over: object = {}, chat = conv, now?: number) => takeAppYes(id, chat, OPEN_APP, { ...call, ...over }, now);
const answer = (elicitationId: string, action: "accept" | "decline") => submitElicitationAnswer({ elicitationId, conversationId: conv, action });

afterEach(async () => {
	await collections.mcpElicitations.deleteMany({ conversationId: conv });
});

describe("one yes to open an app", () => {
	it("covers one call, even when two arrive together", async () => {
		const id = await ask();
		await answer(id, "accept");
		const both = await Promise.all([take(id), take(id)]);
		expect(both.filter(Boolean)).toHaveLength(1);
		expect(await take(id)).toBe(false);
	});
	it("is nothing while unanswered, or when the answer was no", async () => {
		const id = await ask();
		expect(await take(id)).toBe(false);
		await answer(id, "decline");
		expect(await take(id)).toBe(false);
	});
	it("covers only the tool, server and chat it was asked for", async () => {
		const id = await ask();
		await answer(id, "accept");
		expect(await take(id, { tool: "delete" })).toBe(false);
		expect(await take(id, { server: "mail" })).toBe(false);
		expect(await take(id, {}, new ObjectId())).toBe(false);
	});
	it("covers only the arguments it was shown, however their keys are ordered", async () => {
		const id = await ask();
		await answer(id, "accept");
		expect(await take(id, { args: { path: "b.txt", at: { y: 2, x: 1 } } })).toBe(false);
		expect(await take(id, { args: { path: "a.txt" } })).toBe(false);
		expect(await take(id, { args: { at: { x: 1, y: 2 }, path: "a.txt" } })).toBe(true);
	});
	it("runs out with the card's window", async () => {
		const id = await ask();
		await answer(id, "accept");
		expect(await take(id, {}, conv, Date.now() + CONFIRM_WINDOW_MS + 1_000)).toBe(false);
	});
	it("cannot be a yes given to a chat turn's own card, or to an app's own call", async () => {
		for (const kind of ["confirm", APP_CALL] as const) {
			const id = await ask(kind);
			await answer(id, "accept");
			expect(await take(id)).toBe(false);
		}
	});
});

describe("the question an app's own call waits on", () => {
	const open = (now?: number) => openAppCallCard(conv, { ...call, message: "run change on notes" }, now);

	it("is one at a time in a chat, even when two arrive together", async () => {
		const both = await Promise.all([open(), open()]);
		expect(both.filter(Boolean).length).toBeLessThanOrEqual(1);
		const pending = await collections.mcpElicitations.find({ conversationId: conv, status: "pending" }).toArray();
		expect(pending).toHaveLength(both.filter(Boolean).length);
	});
	it("can be asked again once the last was answered, withdrawn or ran out", async () => {
		const first = await open();
		expect(await open()).toBeNull();
		await answer(first as string, "decline");
		const second = await open();
		expect(second).not.toBeNull();
		expect(await open(Date.now() + CONFIRM_WINDOW_MS + 1_000)).not.toBeNull();
	});
	it("is not held up by the card of a person opening an app", async () => {
		await ask(OPEN_APP);
		expect(await open()).not.toBeNull();
	});
});

describe("the person's choice for an app", () => {
	const locals = { sessionId: `apps-${conv.toHexString()}` } as unknown as App.Locals;
	const stored = async () => (await readMcpAppChoices(locals)).pills;
	afterEach(async () => {
		await collections.settings.deleteMany({ sessionId: locals.sessionId });
	});

	it("is kept with their settings, for every chat, until they change it", async () => {
		await saveAppChoice(locals, "notes__card", "pinned");
		expect(await stored()).toEqual({ notes__card: true });
		await saveAppChoice(locals, "notes__card", "listed");
		expect(await stored()).toEqual({});
	});
	it("leaves every other as it stands, so a page open since before cannot turn one back on", async () => {
		await saveAppChoice(locals, "mail__box", "off");
		await Promise.all([saveAppChoice(locals, "notes__card", "pinned"), saveAppChoice(locals, "maps__show", "pinned")]);
		expect(await stored()).toEqual({ mail__box: false, notes__card: true, maps__show: true });
	});
});
