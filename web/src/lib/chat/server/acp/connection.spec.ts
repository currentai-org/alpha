import { afterEach, describe, expect, it, vi } from "vitest";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import type { AgentStreamMessage } from "$lib/chat/acp/types";
import { applyEvent, emptyView } from "$lib/chat/acp/view";
import { AgentError, AgentLink } from "./connection";
import { MODE_OPTION } from "./fromV1";
import { FULL, startTestAgent, streamPair } from "./testAgent";

const open: AgentLink[] = [];
afterEach(() => open.splice(0).forEach((l) => l.close()));

async function connect(opts: { init?: InitializeResponse; signedIn?: boolean } = {}) {
	const { ours, theirs, hangUp } = streamPair();
	const agent = startTestAgent(theirs, opts);
	const link = await AgentLink.open(ours, "/work", "9.9.9");
	open.push(link);
	return { link, agent, hangUp };
}

const say = (link: AgentLink, id: string, text: string) => link.prompt(id, [{ type: "text", text }], [{ kind: "text", text }]);
const ended = (link: AgentLink, id: string) => vi.waitFor(() => expect(link.view(id)?.running).toBe(false));
const without = (caps: Partial<NonNullable<InitializeResponse["agentCapabilities"]>>): InitializeResponse => ({
	...FULL,
	agentCapabilities: { ...FULL.agentCapabilities, ...caps },
});

describe("connecting", () => {
	it("tells the agent only what Alpha can do, with no file or terminal access", async () => {
		const { agent } = await connect();
		expect(agent.of("initialize")[0]).toMatchObject({
			protocolVersion: 1,
			clientInfo: { name: "alpha", version: "9.9.9" },
			clientCapabilities: { elicitation: { form: {}, url: {} }, plan: {}, session: { notices: {}, configOptions: { boolean: {} } } },
		});
		const { clientCapabilities } = agent.of("initialize")[0] as { clientCapabilities: Record<string, unknown> };
		expect(clientCapabilities.terminal ?? false).toBe(false);
		expect(clientCapabilities.fs ?? {}).not.toMatchObject({ readTextFile: true });
		expect(clientCapabilities).not.toHaveProperty("subagents");
	});

	it("refuses an agent that answers with a version Alpha does not speak", async () => {
		await expect(connect({ init: { ...FULL, protocolVersion: 2 } })).rejects.toMatchObject({ code: "unsupported" });
	});

	it("offers only the sign-in methods this page can carry out, and who is signed in", async () => {
		const { link } = await connect();
		expect(link.info.authMethods).toEqual([{ id: "browser", name: "Browser" }]);
		expect(link.info).toMatchObject({ signedIn: true, accounts: ["ada@example.org"], reportedName: "Test agent" });
	});

	it("asks for sign-in when the agent requires it, then starts a session once signed in", async () => {
		const { link } = await connect({ signedIn: false });
		await expect(link.newSession([])).rejects.toMatchObject({ code: "auth_required" });
		await link.authenticate("browser");
		expect(link.info.signedIn).toBe(true);
		await expect(link.newSession([])).resolves.toBe("s1");
	});

	it("tells watchers when the agent goes away, and refuses further work", async () => {
		const { link, hangUp } = await connect();
		const heard: AgentStreamMessage[] = [];
		const stop = link.subscribe((m) => heard.push(m));
		hangUp();
		await vi.waitFor(() => expect(heard.at(-1)?.type).toBe("closed"));
		await expect(link.newSession([])).rejects.toMatchObject({ code: "closed" });
		stop();
	});
});

describe("a turn", () => {
	it("joins chunks of one message, starts a new one at a new message id, and records usage", async () => {
		const { link } = await connect();
		const id = await link.newSession([]);
		say(link, id, "hello");
		await ended(link, id);
		const view = link.view(id);
		expect(view?.entries).toMatchObject([
			{ type: "message", role: "user", parts: [{ text: "hello" }] },
			{ type: "message", role: "agent", parts: [{ text: "Hello" }] },
			{ type: "message", role: "agent", parts: [{ text: "Second message" }] },
			{ type: "stop", reason: "end_turn" },
		]);
		expect(view?.usage).toEqual({ used: 10, size: 100, cost: { amount: 0.5, currency: "USD" } });
		expect(view?.commands).toEqual([{ name: "plan", description: "Make a plan", hint: "goal" }]);
	});

	it("gives a watcher events that rebuild exactly the server's view", async () => {
		const { link } = await connect();
		const id = await link.newSession([]);
		let mine = emptyView(id);
		const stop = link.subscribe((m) => {
			if (m.type === "hello") mine = m.sessions[0];
			if (m.type === "event") mine = applyEvent(mine, m.event);
		});
		say(link, id, "hello");
		await ended(link, id);
		expect(mine).toEqual(link.view(id));
		stop();
	});

	it("shows a plan as the steps and how far each one is", async () => {
		const { link } = await connect();
		const id = await link.newSession([]);
		say(link, id, "plan");
		await ended(link, id);
		expect(link.view(id)?.plans).toMatchObject([
			{ items: [{ text: "Read the notes", status: "completed" }, { text: "Write the summary", status: "in_progress" }] },
		]);
	});

	it("refuses a second message while the first is running", async () => {
		const { link } = await connect();
		const id = await link.newSession([]);
		say(link, id, "wait");
		expect(() => say(link, id, "again")).toThrow(AgentError);
	});

	it("shows the agent's failure and leaves the session usable", async () => {
		const { link } = await connect();
		const id = await link.newSession([]);
		say(link, id, "fail");
		await ended(link, id);
		expect(link.view(id)?.entries.at(-2)).toMatchObject({ type: "notice", severity: "error" });
		say(link, id, "hello");
		await ended(link, id);
		expect(link.view(id)?.entries.at(-1)).toEqual({ type: "stop", reason: "end_turn" });
	});

	it("tells the agent to stop, and the turn ends as cancelled", async () => {
		const { link, agent } = await connect();
		const id = await link.newSession([]);
		say(link, id, "wait");
		await vi.waitFor(() => expect(agent.of("session/prompt")).toHaveLength(1));
		await link.cancel(id);
		await ended(link, id);
		expect(agent.of("session/cancel")).toEqual([{ sessionId: id }]);
		expect(link.view(id)?.entries.at(-1)).toEqual({ type: "stop", reason: "cancelled" });
	});
});

describe("permission", () => {
	async function asked() {
		const { link, agent } = await connect();
		const id = await link.newSession([]);
		say(link, id, "permission");
		await vi.waitFor(() => expect(link.view(id)?.permissions).toHaveLength(1));
		const ask = link.view(id)!.permissions[0];
		return { link, agent, id, ask };
	}

	it("waits for the person, showing the whole command, and answers nothing by itself", async () => {
		const { link, agent, id, ask } = await asked();
		const tool = link.view(id)?.entries.find((e) => e.type === "tool");
		expect(tool).toMatchObject({ tool: { id: ask.toolId, kind: "execute", input: expect.stringContaining("rm -rf build") } });
		await new Promise((r) => setTimeout(r, 50));
		expect(agent.of("permission-outcome")).toEqual([]);
	});

	it.each([
		["yes", "completed"],
		["no", "failed"],
	])("sends the choice %s and nothing else", async (optionId, status) => {
		const { link, agent, id, ask } = await asked();
		link.answerPermission(id, ask.id, optionId);
		await ended(link, id);
		expect(agent.of("permission-outcome")).toEqual([{ outcome: "selected", optionId }]);
		expect(link.view(id)?.entries.find((e) => e.type === "tool")).toMatchObject({ tool: { status } });
		expect(link.view(id)?.permissions).toEqual([]);
	});

	it("refuses an answer the agent did not offer, one from another session, and a second answer", async () => {
		const { link, id, ask } = await asked();
		expect(() => link.answerPermission(id, ask.id, "root")).toThrow(AgentError);
		expect(() => link.answerPermission("other", ask.id, "yes")).toThrow(AgentError);
		link.answerPermission(id, ask.id, "no");
		expect(() => link.answerPermission(id, ask.id, "yes")).toThrow(AgentError);
	});

	it("answers cancelled, never allowed, when the person stops the turn", async () => {
		const { link, agent, id } = await asked();
		await link.cancel(id);
		await ended(link, id);
		expect(agent.of("permission-outcome")).toEqual([{ outcome: "cancelled" }]);
	});
});

describe("questions from the agent", () => {
	it("checks a form answer against the fields asked for before sending it", async () => {
		const { link, agent } = await connect();
		const id = await link.newSession([]);
		say(link, id, "form");
		await vi.waitFor(() => expect(link.view(id)?.inputs).toHaveLength(1));
		const ask = link.view(id)!.inputs[0];
		expect(() => link.answerInput(id, ask.id, { action: "accept", content: { level: "sideways" } })).toThrow(AgentError);
		link.answerInput(id, ask.id, { action: "accept", content: { level: "high" } });
		await ended(link, id);
		expect(agent.of("input-answer")).toEqual([{ action: "accept", content: { level: "high" } }]);
	});

	it("shows the address for a link and says when the agent reports it finished", async () => {
		const { link, agent } = await connect();
		const id = await link.newSession([]);
		say(link, id, "link");
		await vi.waitFor(() => expect(link.view(id)?.inputs[0]).toMatchObject({ mode: "url", url: "https://example.org/connect" }));
		link.answerInput(id, link.view(id)!.inputs[0].id, { action: "accept" });
		await ended(link, id);
		expect(agent.of("input-answer")).toEqual([{ action: "accept" }]);
		expect(link.view(id)?.entries).toContainEqual(expect.objectContaining({ type: "notice", severity: "info" }));
	});
});

describe("sessions", () => {
	it("replays an earlier session's messages when the agent can load it", async () => {
		const { link, agent } = await connect();
		await link.openSession("old", []);
		expect(agent.of("session/load")).toEqual([{ sessionId: "old", cwd: "/work", mcpServers: [] }]);
		expect(link.view("old")?.entries).toMatchObject([
			{ role: "user", parts: [{ text: "earlier question" }] },
			{ role: "agent", parts: [{ text: "earlier answer" }] },
		]);
	});

	it("resumes without messages, and says so, when the agent cannot replay them", async () => {
		const { link, agent } = await connect({ init: without({ loadSession: false }) });
		await link.openSession("old", []);
		expect(agent.of("session/resume")).toHaveLength(1);
		expect(link.view("old")?.entries).toMatchObject([{ type: "notice" }]);
	});

	it("never calls a method the agent did not offer", async () => {
		const { link, agent } = await connect({ init: without({ loadSession: false, sessionCapabilities: {} }) });
		const id = await link.newSession([]);
		await expect(link.openSession("old", [])).rejects.toMatchObject({ code: "unsupported" });
		await expect(link.rename(id, "x")).rejects.toMatchObject({ code: "unsupported" });
		await expect(link.listed(new Set([id]))).resolves.toBeNull();
		await expect(link.remove(id)).resolves.toBe(false);
		for (const method of ["session/load", "session/resume", "session/set_title", "session/delete", "session/close"]) expect(agent.of(method)).toEqual([]);
	});

	it("reads titles only for the sessions asked about, across pages, never someone else's", async () => {
		const { link } = await connect();
		const listed = await link.listed(new Set(["s1"]));
		expect([...(listed ?? [])]).toEqual([["s1", { title: "Mine", updatedAt: "2026-12-01T00:00:00Z" }]]);
	});

	it("puts the oldest idle session away past the limit, and tells the agent", async () => {
		const { link, agent } = await connect();
		for (let i = 0; i < 9; i++) await link.newSession([]);
		expect(agent.of("session/close")).toEqual([{ sessionId: "s1" }]);
		expect(link.view("s1")).toBeUndefined();
		expect(link.view("s9")).toBeDefined();
	});

	it("deletes a session with the agent when it can", async () => {
		const { link, agent } = await connect();
		const id = await link.newSession([]);
		await expect(link.remove(id)).resolves.toBe(true);
		expect(agent.of("session/delete")).toEqual([{ sessionId: id }]);
		expect(link.view(id)).toBeUndefined();
	});
});

describe("settings", () => {
	it("changes a choice and a switch, and takes the agent's whole answer", async () => {
		const { link, agent } = await connect();
		const id = await link.newSession([]);
		await link.setOption(id, "effort", "high");
		await link.setOption(id, "fast", true);
		expect(link.view(id)?.options).toMatchObject([{ id: "effort", value: "high" }, { id: "fast", value: true }]);
		expect(agent.of("session/set_config_option")).toMatchObject([{ value: "high" }, { type: "boolean", value: true }]);
	});

	it("refuses a value the agent did not offer", async () => {
		const { link } = await connect();
		const id = await link.newSession([]);
		await expect(link.setOption(id, "effort", "max")).rejects.toMatchObject({ code: "bad_answer" });
		await expect(link.setOption(id, MODE_OPTION, "yolo")).rejects.toMatchObject({ code: "bad_answer" });
	});
});
