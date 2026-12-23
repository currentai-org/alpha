// The agents this deployment offers, from ACP_AGENTS: a JSON list of
//   { name, title?, url, headers?: { Header: "ENV_VAR_NAME" }, cwd? }              an agent on the network
//   { name, title?, command, args?, env?: { NAME: "ENV_VAR_NAME" }, cwd }           an agent started here
// As in MCP_SERVERS, a secret is named by the env var that holds it and never written in the list.
//
// Only the operator's environment supplies a command. No route, form or stored row can add one.
import { isAbsolute } from "node:path";
import { agentHttpHostIsLocal } from "$lib/chat/server/agentService";
import { config } from "$lib/chat/server/config";
import { logger } from "$lib/chat/server/logger";
import { NAME_RE } from "$lib/chat/server/mcp/servers";
import { isValidUrl } from "$lib/chat/server/urlSafety";

type Common = {
	name: string;
	title: string;
	/** The absolute folder a session works in, on the agent's side. */
	cwd: string;
};
export type RemoteAgent = Common & { kind: "remote"; url: string; headers: Record<string, string> };
export type LocalAgent = Common & { kind: "local"; command: string; args: string[]; env: Record<string, string> };
export type AgentConfig = RemoteAgent | LocalAgent;

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SCHEMES = new Set(["https:", "wss:", "http:", "ws:"]);

type Env = (name: string) => string | undefined;

/** An encrypted public address, or a plain one on this stack's own network. */
function safeAgentUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || !URL.canParse(raw)) return null;
	const url = new URL(raw);
	if (!SCHEMES.has(url.protocol) || url.username || url.password) return null;
	if (url.protocol === "http:" || url.protocol === "ws:") return agentHttpHostIsLocal(url) ? url.href : null;
	return isValidUrl(url.href.replace(/^wss:/, "https:")) ? url.href : null;
}

/** `{ KEY: "ENV_VAR_NAME" }` to `{ KEY: value }`, or the reason it cannot be. */
function fromEnv(raw: unknown, keyRe: RegExp, env: Env): Record<string, string> | string {
	if (raw === undefined) return {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "must be an object";
	const out: Record<string, string> = {};
	for (const [key, envName] of Object.entries(raw)) {
		if (!keyRe.test(key)) return `${key} is not a legal name`;
		if (typeof envName !== "string" || !ENV_NAME_RE.test(envName)) return `${key} must name an env var, not carry a value`;
		const value = env(envName)?.trim();
		if (!value) return `env var ${envName} for ${key} is unset`;
		out[key] = value;
	}
	return out;
}

function parseEntry(entry: unknown, env: Env): AgentConfig | string {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "not an object";
	const e = entry as Record<string, unknown>;
	if (typeof e.name !== "string" || !NAME_RE.test(e.name)) return "name must match [a-z][a-z0-9-]{0,23}";
	const name = e.name;
	const title = typeof e.title === "string" && e.title.trim() ? e.title.trim().slice(0, 60) : name;
	if (e.cwd !== undefined && (typeof e.cwd !== "string" || !isAbsolute(e.cwd))) return `${name}: cwd must be an absolute path`;
	if ((e.url === undefined) === (e.command === undefined)) return `${name}: give either url or command`;
	if (e.url !== undefined) {
		const url = safeAgentUrl(e.url);
		if (!url) return `${name}: url must be https or wss, or http or ws on this stack's own network`;
		const headers = fromEnv(e.headers, HEADER_NAME_RE, env);
		if (typeof headers === "string") return `${name}: headers ${headers}`;
		return { kind: "remote", name, title, cwd: (e.cwd as string | undefined) ?? "/", url, headers };
	}
	if (typeof e.command !== "string" || !e.command.trim()) return `${name}: command must be a program`;
	const args = e.args ?? [];
	if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) return `${name}: args must be a list of strings`;
	if (e.cwd === undefined) return `${name}: a local agent needs a cwd`;
	const vars = fromEnv(e.env, ENV_NAME_RE, env);
	if (typeof vars === "string") return `${name}: env ${vars}`;
	return { kind: "local", name, title, cwd: e.cwd as string, command: e.command, args, env: vars };
}

/** Parses the list. A bad entry is dropped on its own and says why in the log. */
export function parseAgents(raw: string | undefined, env: Env): AgentConfig[] {
	const text = raw?.trim();
	if (!text) return [];
	let list: unknown;
	try {
		list = JSON.parse(text);
	} catch {
		list = null;
	}
	if (!Array.isArray(list)) {
		logger.error({ leg: "acp" }, "[acp] ACP_AGENTS is not a JSON list; no agents are offered");
		return [];
	}
	const out: AgentConfig[] = [];
	list.forEach((entry, index) => {
		const parsed = parseEntry(entry, env);
		const reason = typeof parsed === "string" ? parsed : out.some((a) => a.name === parsed.name) ? `duplicate name ${parsed.name}` : null;
		if (reason) logger.error({ leg: "acp", index, reason }, "[acp] agent entry dropped");
		else out.push(parsed as AgentConfig);
	});
	return out;
}

let cached: { raw: string | undefined; agents: AgentConfig[] } | undefined;

export function configuredAgents(): AgentConfig[] {
	const raw = Reflect.get(config, "ACP_AGENTS") as string | undefined;
	if (cached?.raw !== raw || !cached) {
		// Config answers "" for a name it does not know, which an operator's own variable is.
		cached = { raw, agents: parseAgents(raw, (n) => (Reflect.get(config, n) as string | undefined) || process.env[n]) };
	}
	return cached.agents;
}
