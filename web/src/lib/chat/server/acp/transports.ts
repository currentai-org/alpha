// How bytes reach an agent. Each function here returns a message stream and a way to end it; what the
// messages mean is connection.ts's business.
//
// stdio is the protocol's one stable transport. The network transport follows its Streamable HTTP and
// WebSocket proposal, which is still a draft, and the SDK exports both clients as experimental.
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { createWebSocketStream, type WebSocketConstructor } from "@agentclientprotocol/sdk/experimental/ws-client";
import { logger } from "$lib/chat/server/logger";
import { originScopedFetch } from "$lib/chat/server/mcp/servers";
import type { AgentConfig, LocalAgent, RemoteAgent } from "./agents";
import { localAgentsAllowed } from "./gate";

export type AgentTransport = { stream: Stream; close: () => void };

/** What a local agent inherits. Everything else in this process's environment, its secrets included, stays here. */
const INHERITED = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA", "USERPROFILE"];
const KILL_AFTER_MS = 3_000;

export function localEnv(agent: LocalAgent, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of INHERITED) {
		const value = from[name];
		if (value) env[name] = value;
	}
	return { ...env, ...agent.env };
}

/** Ends the agent and whatever it started: it leads its own process group. */
function endProcess(child: ChildProcess): void {
	const signal = (name: NodeJS.Signals) => {
		try {
			if (child.pid && process.platform !== "win32") process.kill(-child.pid, name);
			else child.kill(name);
		} catch {
			// Already gone.
		}
	};
	signal("SIGTERM");
	setTimeout(() => signal("SIGKILL"), KILL_AFTER_MS).unref();
}

function startLocal(agent: LocalAgent): AgentTransport {
	// Checked again here, so no caller can start a process by forgetting to ask.
	if (!localAgentsAllowed()) throw new Error("This deployment does not start local agents.");
	const child = spawn(agent.command, agent.args, {
		cwd: agent.cwd,
		env: localEnv(agent),
		stdio: ["pipe", "pipe", "pipe"],
		shell: false,
		detached: process.platform !== "win32",
	});
	child.on("error", (err) => {
		logger.error({ leg: "acp", agent: agent.name, err: err.message }, "[acp] local agent could not start");
		child.stdout.destroy();
	});
	child.on("exit", (code, signal) => logger.info({ leg: "acp", agent: agent.name, code, signal }, "[acp] local agent ended"));
	// A write to an agent that has gone away is reported by the closed stream, not as a crash here.
	child.stdin.on("error", () => {});
	// Drained so a chatty agent never blocks. It can quote a person's files, so only its size is logged.
	child.stderr.on("data", (d: Buffer) => logger.debug({ leg: "acp", agent: agent.name, bytes: d.length }, "[acp] agent stderr"));
	return {
		stream: ndJsonStream(
			Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
			Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
		),
		close: () => endProcess(child),
	};
}

/** Node's own WebSocket takes headers in its second argument; the SDK passes them in a third. */
const NodeWebSocket = class {
	constructor(url: string, protocols?: string | string[], options?: { headers?: Record<string, string> }) {
		return new WebSocket(url, { ...(protocols ? { protocols } : {}), headers: options?.headers } as unknown as string[]);
	}
} as unknown as WebSocketConstructor;

function openRemote(agent: RemoteAgent): AgentTransport {
	const url = new URL(agent.url);
	const stream = url.protocol.startsWith("ws")
		? createWebSocketStream(agent.url, { headers: agent.headers, WebSocket: NodeWebSocket })
		: createHttpStream(agent.url, {
				headers: agent.headers,
				// Holds every request and redirect to the operator's origin. The address itself is the
				// operator's own and may be on this stack's private network, so it takes the plain fetch.
				fetch: originScopedFetch(url.origin, fetch) as typeof fetch,
			});
	return { stream, close: () => {} };
}

export function openTransport(agent: AgentConfig): AgentTransport {
	return agent.kind === "local" ? startLocal(agent) : openRemote(agent);
}
