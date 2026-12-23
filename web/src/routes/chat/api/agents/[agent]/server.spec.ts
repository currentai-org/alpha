import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLink } from "$lib/chat/server/acp/connection";
import { startTestAgent, streamPair } from "$lib/chat/server/acp/testAgent";

const state = vi.hoisted(() => ({
	rows: new Map<string, string>(),
	refusal: null as string | null,
	link: null as unknown,
	servers: [] as { name: string; authKind: string }[],
}));

vi.mock("$lib/chat/server/acp/gate", () => ({ acpAgentsEnabled: () => true, mayUseLocalAgents: () => false }));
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

import { POST } from "./+server";

let agent: ReturnType<typeof startTestAgent>;
beforeEach(async () => {
	Object.assign(state, { rows: new Map(), refusal: null, servers: [] });
	const { ours, theirs } = streamPair();
	agent = startTestAgent(theirs);
	state.link = await AgentLink.open(ours, "/", "1");
});
afterEach(() => (state.link as AgentLink).close());

/** The status of a post, thrown or returned, and what it answered. */
async function post(userId: string | null, body: unknown, opts: { agent?: string; type?: string } = {}) {
	const event = {
		locals: { user: userId ? { _id: userId } : undefined },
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
