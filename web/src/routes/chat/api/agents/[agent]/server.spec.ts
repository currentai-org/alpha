import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLink } from "$lib/chat/server/acp/connection";
import { startTestAgent, streamPair } from "$lib/chat/server/acp/testAgent";

const state = vi.hoisted(() => ({
	rows: new Map<string, string>(),
	refusal: null as string | null,
	link: null as unknown,
	servers: [] as { name: string; authKind: string }[],
}));

vi.mock("$lib/chat/server/acp/gate", async (original) => ({ ...(await original<object>()), acpAgentsEnabled: () => true, mayUseLocalAgents: () => false }));
vi.mock("$lib/chat/server/acp/agents", () => ({
	configuredAgents: () => [
		{ kind: "remote", name: "helper", title: "Helper", cwd: "/", url: "https://agent.example.org", headers: {} },
		{ kind: "local", name: "coder", title: "Coder", cwd: "/", command: "coder", args: [], env: {} },
	],
}));
vi.mock("$lib/chat/server/acp/manager", () => ({ linkFor: async () => state.link }));
vi.mock("$lib/chat/server/acp/screen", () => ({ promptRefusal: async () => state.refusal }));
vi.mock("$lib/chat/server/chat/rateLimit", () => ({ enforceRequestRateLimits: async () => {} }));
vi.mock("$lib/chat/server/mcp/servers", async (original) => ({ ...(await original<object>()), mcpServersEnabled: () => true }));
vi.mock("$lib/chat/server/db/userMcpServers", async (original) => ({ ...(await original<object>()), listUserMcpServers: async () => state.servers }));
vi.mock("$lib/chat/server/mcp/userServers", async (original) => ({
	...(await original<object>()),
	userServerConfigs: (rows: { name: string }[]) => rows.map((r) => ({ name: r.name, url: `https://${r.name}.example.org`, headers: { Authorization: "Bearer t" } })),
}));
vi.mock("$lib/chat/server/db/acpSessions", () => ({
	getAcpSession: async (userId: string, _agent: string, sessionId: string) => (state.rows.get(sessionId) === userId ? { sessionId, title: null, sharedServers: [] } : null),
	claimAcpSession: async ({ userId, sessionId }: { userId: string; sessionId: string }) => {
		if (state.rows.has(sessionId)) return false;
		state.rows.set(sessionId, userId);
		return true;
	},
	listAcpSessions: async () => [],
	touchAcpSession: async () => {},
	deleteAcpSession: async (_u: string, _a: string, sessionId: string) => void state.rows.delete(sessionId),
}));

import type { AgentStreamMessage } from "$lib/chat/acp/types";
import { POST } from "./+server";
import { GET } from "./events/+server";

let agent: ReturnType<typeof startTestAgent>;
beforeEach(async () => {
	Object.assign(state, { rows: new Map(), refusal: null, servers: [] });
	const { ours, theirs } = streamPair();
	agent = startTestAgent(theirs);
	state.link = await AgentLink.open(ours, "/", "1");
});
afterEach(() => (state.link as AgentLink).close());

/** The status of a post, thrown or returned, and what it answered. */
async function post(userId: string | null, body: unknown, opts: { agent?: string; type?: string; role?: string } = {}) {
	const event = {
		locals: { user: userId ? { _id: userId, role: opts.role } : undefined },
		params: { agent: opts.agent ?? "helper" },
		request: new Request("http://localhost/api", { method: "POST", headers: { "content-type": opts.type ?? "application/json" }, body: JSON.stringify(body) }),
		getClientAddress: () => "127.0.0.1",
	} as unknown as Parameters<typeof POST>[0];
	try {
		const res = await POST(event);
		return { status: res.status, body: (await res.json()) as Record<string, string> };
	} catch (e) {
		return { status: (e as { status: number }).status, body: {} as Record<string, string> };
	}
}
const start = async (userId: string, share: string[] = []) => (await post(userId, { op: "new", share })).body.sessionId;

describe("who may do what with an agent", () => {
	it.each([
		{ op: "open" },
		{ op: "prompt", text: "hi", attachments: [] },
		{ op: "cancel" },
		{ op: "permission", id: "p", optionId: "yes" },
		{ op: "input", id: "i", answer: { action: "decline" } },
		{ op: "option", id: "effort", value: "high" },
		{ op: "rename", title: "x" },
		{ op: "delete" },
	])("another account's $op finds no session, and nothing reaches the agent", async (body) => {
		const sessionId = await start("ada");
		const before = agent.seen.length;
		expect((await post("bob", { ...body, sessionId })).status).toBe(404);
		expect(agent.seen).toHaveLength(before);
	});

	it("refuses a guest, an agent that is not offered, and a local agent to someone who may not use one", async () => {
		expect((await post(null, { op: "sessions" })).status).toBe(401);
		expect((await post("ada", { op: "sessions" }, { agent: "nope" })).status).toBe(404);
		expect((await post("ada", { op: "sessions" }, { agent: "coder" })).status).toBe(404);
	});

	it("refuses a post a page on another site could send without asking", async () => {
		expect((await post("ada", { op: "sessions" }, { type: "text/plain" })).status).toBe(415);
	});
});

/** Everything a person's event stream carries while `during` runs, up to the first `until`. */
async function heard(role: string | undefined, until: AgentStreamMessage["type"], during: () => Promise<unknown> = async () => {}) {
	const gone = new AbortController();
	const event = {
		locals: { user: { _id: "ada", role } },
		params: { agent: "helper" },
		request: new Request("http://localhost/api/events", { signal: gone.signal }),
	} as unknown as Parameters<typeof GET>[0];
	const reader = (await GET(event)).body!.pipeThrough(new TextDecoderStream()).getReader();
	const messages: AgentStreamMessage[] = [];
	const running = during();
	while (messages.at(-1)?.type !== until) {
		const { value, done } = await reader.read();
		if (done) break;
		for (const line of value.split("\n")) if (line.startsWith("data: ")) messages.push(JSON.parse(line.slice(6)));
	}
	await running;
	gone.abort();
	return messages;
}

describe("signing a shared agent in and out", () => {
	it.each([undefined, "user", "operator"])("is refused to role %s, and nothing reaches the agent", async (role) => {
		expect((await post("ada", { op: "authenticate", methodId: "browser" }, { role })).status).toBe(403);
		expect((await post("ada", { op: "signOut" }, { role })).status).toBe(403);
		expect([...agent.of("authenticate"), ...agent.of("logout")]).toEqual([]);
	});

	it("is done for an admin", async () => {
		expect((await post("ada", { op: "signOut" }, { role: "admin" })).status).toBe(200);
		expect((await post("ada", { op: "authenticate", methodId: "browser" }, { role: "admin" })).status).toBe(200);
		expect([agent.of("logout"), agent.of("authenticate")].map((calls) => calls.length)).toEqual([1, 1]);
	});

	// The sign-in happens while each listens, so both the first message and the later update are read.
	const signIn = () => (state.link as AgentLink).authenticate("browser");

	it("names the accounts in use to an admin", async () => {
		const [hello, info] = await heard("admin", "info", signIn);
		const seen = { accounts: ["ada@example.org"], managesSignIn: true, authMethods: [{ id: "browser" }], can: { signOut: true } };
		expect(hello).toMatchObject({ type: "hello", info: seen });
		expect(info).toMatchObject({ type: "info", info: seen });
	});

	it("tells anyone else only whether the agent is signed in, never as whom or how", async () => {
		const messages = await heard("user", "info", signIn);
		expect(messages.map((m) => m.type)).toEqual(["hello", "info"]);
		const unseen = { signedIn: true, accounts: [], managesSignIn: false, authMethods: [], can: { signOut: false } };
		for (const message of messages) expect(message).toMatchObject({ info: unseen });
		expect(JSON.stringify(messages)).not.toContain("ada@example.org");
	});
});

describe("what leaves for the agent", () => {
	it("sends nothing of a message the screen refuses", async () => {
		const sessionId = await start("ada");
		state.refusal = "Not this one.";
		expect((await post("ada", { op: "prompt", sessionId, text: "hi", attachments: [] })).status).toBe(422);
		expect(agent.of("session/prompt")).toEqual([]);
	});

	it("sends a text file as an embedded file and a picture as a picture", async () => {
		const sessionId = await start("ada");
		const attachments = [
			{ kind: "text", name: "a b.txt", text: "words" },
			{ kind: "image", name: "p.png", mimeType: "image/png", data: "AAAA" },
		];
		expect((await post("ada", { op: "prompt", sessionId, text: "look", attachments })).status).toBe(200);
		await vi.waitFor(() => expect(agent.of("session/prompt")).toHaveLength(1));
		expect(agent.of("session/prompt")[0]).toMatchObject({
			prompt: [
				{ type: "text", text: "look" },
				{ type: "resource", resource: { uri: "attachment:///a%20b.txt", text: "words" } },
				{ type: "image", mimeType: "image/png", data: "AAAA" },
			],
		});
	});

	it("hands over only connectors the person ticked, owns, and that do not need Alpha to renew them", async () => {
		state.servers = [
			{ name: "notes", authKind: "bearer" },
			{ name: "mail", authKind: "oauth" },
			{ name: "files", authKind: "bearer" },
		];
		await start("ada", ["notes", "mail", "someone-elses"]);
		expect(agent.of("session/new")[0]).toMatchObject({
			mcpServers: [{ type: "http", name: "notes", url: "https://notes.example.org", headers: [{ name: "Authorization", value: "Bearer t" }] }],
		});
		await start("ada");
		expect(agent.of("session/new")[1]).toMatchObject({ mcpServers: [] });
	});
});
