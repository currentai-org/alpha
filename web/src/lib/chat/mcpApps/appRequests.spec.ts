// The page's half of an open app's requests: what reaches the server, and what the person is asked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appRequests, linkToOpen, type AppAnswer, type AppQuestion } from "./appRequests";

const card = { status: "confirm", confirmId: "c".repeat(24), title: "run write on notes", summary: "{}", deadlineAt: 0 };
const done = (n = 1) => ({ status: "done", result: { content: [], n } });

let sent: { url: string; body: { request?: { quiet?: boolean; [key: string]: unknown }; [key: string]: unknown } }[];
let answers: { status?: number; body: unknown }[];
let questions: { question: AppQuestion; answer: (said: AppAnswer) => void }[];
beforeEach(() => {
	sent = [];
	answers = [];
	questions = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		if (init.signal?.aborted) throw new DOMException("closed", "AbortError");
		sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
		const { status = 200, body } = answers.shift() ?? { body: done() };
		return Response.json(body, { status });
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const app = () =>
	appRequests({
		fnName: "notes__show",
		conversationId: "a".repeat(24),
		ask: (question) => new Promise((answer) => questions.push({ question, answer })),
	});
const asked = (n: number) => vi.waitFor(() => expect(questions).toHaveLength(n));

describe("an app's call", () => {
	it("names the open app and its chat, and brings the result back", async () => {
		expect(await app().callTool({ name: "poll", arguments: { a: 1 } })).toEqual({ content: [], n: 1 });
		expect(sent[0].body).toEqual({ fnName: "notes__show", conversationId: "a".repeat(24), request: { method: "tools/call", name: "poll", arguments: { a: 1 } } });
	});
	it("waits for the person, then goes again with their yes and the same arguments", async () => {
		answers = [{ body: card }, { body: done(2) }];
		const call = app().callTool({ name: "write", arguments: { path: "a" } });
		await asked(1);
		questions[0].answer(true);
		expect(await call).toMatchObject({ n: 2 });
		expect(sent[1].body.request).toEqual({ method: "tools/call", name: "write", arguments: { path: "a" }, confirmId: card.confirmId });
	});
	it("polling puts one question to the person at a time, and none again after a no", async () => {
		answers = [{ body: card }, { status: 409, body: { reason: "busy" } }, { status: 409, body: { reason: "busy" } }];
		const requests = app();
		const first = requests.callTool({ name: "write" });
		await asked(1);
		await expect(requests.callTool({ name: "write" })).rejects.toThrow(/not being asked again/);
		questions[0].answer(false);
		await expect(first).rejects.toThrow(/did not allow/);
		await expect(requests.callTool({ name: "write" })).rejects.toThrow(/not being asked again/);
		expect(sent.map((s) => s.body.request?.quiet)).toEqual([undefined, true, true]);
		expect(questions).toHaveLength(1);
	});
	it("withdraws a question that arrives while another is open, rather than stacking it", async () => {
		answers = [{ body: card }, { body: { ...card, confirmId: "d".repeat(24) } }];
		const requests = app();
		const both = Promise.allSettled([requests.callTool({ name: "write" }), requests.callTool({ name: "erase" })]);
		await asked(1);
		await vi.waitFor(() => expect(sent.at(-1)?.body).toEqual({ elicitationId: "d".repeat(24), action: "cancel" }));
		questions[0].answer(false);
		expect((await both).map((r) => r.status)).toEqual(["rejected", "rejected"]);
		expect(questions).toHaveLength(1);
	});
	it("counts a question taken back as neither yes nor no: nothing runs, and the app may ask again", async () => {
		const second = "d".repeat(24);
		answers = [{ body: card }, { body: {} }, { body: { ...card, confirmId: second } }, { body: done(2) }];
		const requests = app();
		const first = requests.callTool({ name: "write" });
		await asked(1);
		questions[0].answer(null);
		await expect(first).rejects.toThrow(/taken back/);
		const again = requests.callTool({ name: "write" });
		await asked(2);
		questions[1].answer(true);
		expect(await again).toMatchObject({ n: 2 });
		expect(sent[1].body).toEqual({ elicitationId: card.confirmId, action: "cancel" });
		expect(sent.slice(2).map((s) => [s.body.request?.quiet, s.body.request?.confirmId])).toEqual([[undefined, undefined], [undefined, second]]);
	});
	it("started again, is not asked about what it wanted before, keeps a no, and waits for the old question to be gone", async () => {
		answers = [{ body: card }];
		const requests = app();
		const no = requests.callTool({ name: "erase" });
		await asked(1);
		questions[0].answer(false);
		await expect(no).rejects.toThrow(/did not allow/);
		answers = [{ body: { ...card, confirmId: "d".repeat(24) } }];
		const before = requests.callTool({ name: "write" });
		requests.restart();
		await expect(before).rejects.toThrow(/not being asked/);
		expect(questions).toHaveLength(1);
		await requests.callTool({ name: "write" });
		await requests.callTool({ name: "erase" });
		expect(sent.slice(2).map((s) => s.body.action ?? [s.body.request?.name, s.body.request?.quiet])).toEqual(["cancel", ["write", undefined], ["erase", true]]);
	});
	it("ends with the app: nothing more is sent, and no question is left standing", async () => {
		const requests = app();
		requests.close();
		await expect(requests.callTool({ name: "poll" })).rejects.toThrow(/no longer available/);
		expect(await requests.openLink("https://example.org")).toBe(false);
		expect(sent).toEqual([]);
		expect(questions).toEqual([]);
	});
	it("is told in words of a refusal, a limit and an answer that never came", async () => {
		answers = [{ status: 403, body: { reason: "blocked" } }, { status: 429, body: { message: "slow down" } }, { status: 502, body: {} }];
		const { callTool } = app();
		await expect(callTool({ name: "a" })).rejects.toThrow(/turned this tool off/);
		await expect(callTool({ name: "a" })).rejects.toThrow(/Too many requests/);
		await expect(callTool({ name: "a" })).rejects.toThrow(/could not be reached/);
	});
});

describe("an app's link", () => {
	it("is only ever a plain https address", () => {
		expect(linkToOpen("https://example.org/a?b=c#d")).toBe("https://example.org/a?b=c#d");
		for (const bad of ["http://example.org", "javascript:alert(1)", "data:text/html,x", "//example.org", "mailto:a@example.org", "https://bank.example@evil.example/", `https://example.org/${"x".repeat(3000)}`]) {
			expect(linkToOpen(bad), bad).toBeNull();
		}
	});
	it("shows a lookalike name as the address it really is", () => {
		expect(linkToOpen("https://аpple.com/")).toBe("https://xn--pple-43d.com/");
	});
	it("opens on a yes alone, and a no quietens the next ones for a while", async () => {
		vi.useFakeTimers();
		const requests = app();
		const first = requests.openLink("https://example.org/");
		expect(questions[0].question).toEqual({ kind: "link", url: "https://example.org/" });
		expect(await requests.openLink("https://example.org/two")).toBe(false);
		questions[0].answer(false);
		expect(await first).toBe(false);
		expect(await requests.openLink("https://example.org/")).toBe(false);
		expect(questions).toHaveLength(1);
		vi.advanceTimersByTime(6_000);
		const again = requests.openLink("https://example.org/");
		questions[1].answer(true);
		expect(await again).toBe(true);
	});
});
