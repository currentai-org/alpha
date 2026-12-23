// Real processes and a real socket: what a mocked spawn would hide is exactly what matters here.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, methods } from "@agentclientprotocol/sdk";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";

vi.mock("./gate", () => ({ localAgentsAllowed: () => true }));

import type { LocalAgent } from "./agents";
import { AgentLink } from "./connection";
import { localEnv, openTransport, type AgentTransport } from "./transports";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));
function opened(t: AgentTransport): AgentTransport {
	cleanups.push(t.close);
	return t;
}

const node = (script: string): LocalAgent => ({ kind: "local", name: "n", title: "n", cwd: "/", command: process.execPath, args: ["-e", script], env: {} });
/** Answers `initialize`, naming the variables and child process it has, and stays up. */
const ANSWERS = `
const child = require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1e3)"]);
let buf = "";
process.stdin.on("data", d => { buf += d; for (let i; (i = buf.indexOf("\\n")) >= 0; buf = buf.slice(i + 1)) {
  const msg = JSON.parse(buf.slice(0, i));
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1,
    agentInfo: { name: String(child.pid), version: Object.keys(process.env).join(",") } } }) + "\\n");
} });`;

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("an agent started here", () => {
	it("gets its own variables and the basics, and none of this server's secrets", async () => {
		vi.stubEnv("OPENAI_API_KEY", "do-not-leak");
		try {
			const config = { ...node(ANSWERS), env: { MINE: "1" } };
			expect(Object.keys(localEnv(config))).not.toContain("OPENAI_API_KEY");
			const link = await AgentLink.open(opened(openTransport(config)).stream, "/", "1");
			const names = link.info.reportedVersion?.split(",") ?? [];
			expect(names).toEqual(expect.arrayContaining(["MINE", "PATH"]));
			expect(names).not.toContain("OPENAI_API_KEY");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("ends with everything it started when its connection is closed", async () => {
		const transport = opened(openTransport(node(ANSWERS)));
		const link = await AgentLink.open(transport.stream, "/", "1");
		const grandchild = Number(link.info.reportedName);
		expect(alive(grandchild)).toBe(true);
		transport.close();
		await link.closed;
		await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5_000 });
	});

	it.each([
		["exits at once", node("process.exit(3)")],
		["does not exist", { ...node(""), command: "/no/such/program" }],
	])("is reported, not waited for, when it %s", async (_, config) => {
		await expect(AgentLink.open(opened(openTransport(config)).stream, "/", "1")).rejects.toMatchObject({ code: expect.stringMatching(/closed|failed/) });
	});
});

describe("an agent on the network", () => {
	async function serve(): Promise<{ port: number; auth: (string | undefined)[] }> {
		const auth: (string | undefined)[] = [];
		const app = agent({ name: "remote" })
			.onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentInfo: { name: "remote", version: "1" } }))
			.onRequest(methods.agent.session.new, () => ({ sessionId: "r1" }))
			.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "over the network" } },
				});
				return { stopReason: "end_turn" };
			});
		const handler = createNodeHttpHandler(new AcpServer({ createAgent: () => app }));
		const server: Server = createServer((req, res) => {
			auth.push(req.headers.authorization);
			void handler(req, res);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => {
			server.closeAllConnections();
			server.close();
		});
		return { port: (server.address() as AddressInfo).port, auth };
	}

	it("completes a turn over HTTP, sending the operator's header on every request", async () => {
		const { port, auth } = await serve();
		const { stream } = opened(
			openTransport({ kind: "remote", name: "r", title: "r", cwd: "/", url: `http://127.0.0.1:${port}/acp`, headers: { Authorization: "Bearer t" } })
		);
		const link = await AgentLink.open(stream, "/", "1");
		cleanups.push(() => link.close());
		const id = await link.newSession([]);
		link.prompt(id, [{ type: "text", text: "hi" }], [{ kind: "text", text: "hi" }]);
		await vi.waitFor(() => expect(link.view(id)?.running).toBe(false));
		expect(link.view(id)?.entries).toContainEqual(expect.objectContaining({ role: "agent", parts: [{ kind: "text", text: "over the network" }] }));
		expect(new Set(auth)).toEqual(new Set(["Bearer t"]));
	});
});
