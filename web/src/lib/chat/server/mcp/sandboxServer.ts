// The conversation's sandbox as an MCP server on a native chat turn. the sandbox service serves the
// box the agent runs in at `/mcp/` (sandbox/api/sandbox_mcp.py): Python and a shell, the
// conversation's own workdir, no network and an environment built from nothing. Chat already has web
// search, so with these tools beside it one turn can look something up and then compute on it.
//
// The server is defined here in code. MCP_SERVERS cannot carry it, because two of its headers are per request: the
// visitor's subject (the same derivation the agent turn uses, so both land in one workdir) and the
// conversation id, which keys that workdir.
//
// Its tools run without a confirmation card unless the person chose ask or never for one in Settings →
// Connectors. What the card guards against is a tool reaching out or leaking; this box can do neither,
// and Claude Code, Cursor and Claude.ai all run sandboxed code without asking per call.
// A tool here that ever gains network goes back behind the card.
import { flagEnabledOr } from "$lib/chat/server/flags";
import { agentHttpHostIsLocal, agentServiceHeaders, agentServiceToken, agentServiceUrl } from "$lib/chat/server/agentService";
import { selfHostEdition } from "$lib/chat/server/edition";
import { demoMode } from "$lib/chat/server/demo";
import { logger } from "$lib/chat/server/logger";
import type { McpToolPolicy } from "$lib/chat/mcpToolPolicy";
import { originScopedFetch, type McpServerConfig } from "./servers";
import type { ServerTool } from "./serverTools";

/** PostHog flag key. Owner: chat. Gates whether a native turn gets the sandbox's tools.
 *  @internal exported for flagKeys.spec */
export const ONE_CHAT_SANDBOX_FLAG = "one-chat-sandbox";
export const SANDBOX_SERVER_NAME = "sandbox";

// A sandbox turn's rounds and calls, and a long task's, are in loop/turnBudget.ts.
/** How long one command may run, sent as `x-agent-sandbox-timeout`. the sandbox service caps what it is asked
 *  (RUN_TIMEOUT_MAX_SECS, 120 s by default). A chat turn keeps a person waiting, so its command gets 7 s; a long
 *  task's turn runs on the worker with nobody watching, so a test run or a build gets the full 120 s.
 *  @internal exported for sandboxServer.spec */
export const SANDBOX_COMMAND_SECS = 7;
export const SANDBOX_BACKGROUND_COMMAND_SECS = 120;
/** One sandbox call: up to 60 s waiting for a slot on a full host (E2B_BUSY_WAIT_SECS), then the command's own
 *  time, then a margin for the reply. The SDK's 60 s default would cut off a call that was about to run. */
const SANDBOX_CALL_MARGIN_MS = 23_000;
const callTimeoutMs = (commandSecs: number) => 60_000 + commandSecs * 1000 + SANDBOX_CALL_MARGIN_MS;

/** On by default; the guards it rests on are listed at the flag's entry in flagKeys.ts. */
function oneChatSandboxEnabled(): boolean {
	return flagEnabledOr(ONE_CHAT_SANDBOX_FLAG, () => true);
}

type SandboxDeps = { enabled?: () => boolean; url?: () => string; selfHost?: () => boolean; demo?: () => boolean };

/** Where this server's sandbox is, or why a signed-in turn gets none; no reason when the operator turned the flag
 *  off. Plain http is for a self-host's own network only, since every call carries the sandbox's token. */
function sandboxAddress(deps: SandboxDeps): { url: URL; localHttp: boolean } | { refused?: string } {
	if ((deps.demo ?? demoMode)()) return { refused: "the no-data demo runs no code" };
	if (!(deps.enabled ?? oneChatSandboxEnabled)()) return {};
	const base = (deps.url ?? agentServiceUrl)();
	if (!base) return { refused: "SANDBOX_URL is unset" };
	let url: URL;
	try {
		url = new URL("/mcp/", base);
	} catch {
		return { refused: "SANDBOX_URL is not a URL" };
	}
	const localHttp = url.protocol === "http:" && (deps.selfHost ?? selfHostEdition)() && agentHttpHostIsLocal(url);
	if (url.protocol !== "https:" && !localHttp) return { refused: `plain http to ${url.host} outside a self-host's own network` };
	return { url, localHttp };
}

/** A self-host whose signed-in people get the sandbox. A guest here gets none (sandboxServerFor), so the prompt
 *  tells them an account is what they lack (textGeneration/persona.ts, accountSandboxFact). */
export function selfHostSandboxForAccounts(deps: SandboxDeps = {}): boolean {
	return (deps.selfHost ?? selfHostEdition)() && "url" in sandboxAddress(deps);
}

/** The sandbox server for this conversation, or undefined for a guest, when the flag is off, the
 *  deployment has no agent service, or its address is not https. A self-host edition may reach it over
 *  http on its own network only (agentHttpHostIsLocal), as its agent profile does at http://agent:8731. A
 *  guest never gets it, whatever the
 *  flag's release conditions say: running code is for signed-in accounts. The no-data demo (ALPHA_DEMO) never
 *  gets it either, even for a session signed in before the demo was turned on: the demo runs no code. */
export function sandboxServerFor(
	conversationId: string,
	locals: App.Locals | undefined,
	deps: SandboxDeps & { token?: () => string } = {}
): McpServerConfig | undefined {
	if (!locals?.user?._id) return undefined;
	const none = (reason: string) => {
		logger.info({ leg: "sandbox", reason, backgroundTask: Boolean(locals.backgroundTask) }, "[sandbox] not offered this turn");
		return undefined;
	};
	// The flag off is the operator's choice. Past it, a signed-in turn that still gets no sandbox says
	// which setting refused it, so an operator whose chat cannot run code sees why.
	const address = sandboxAddress(deps);
	if (!("url" in address)) return address.refused ? none(address.refused) : undefined;
	if (!conversationId) return none("no conversation id");
	const { url, localHttp } = address;
	const commandSecs = locals.backgroundTask ? SANDBOX_BACKGROUND_COMMAND_SECS : SANDBOX_COMMAND_SECS;
	return {
		name: SANDBOX_SERVER_NAME,
		url: url.href,
		headers: {
			...agentServiceHeaders((deps.token ?? agentServiceToken)(), locals),
			"x-agent-session": conversationId,
			"x-agent-sandbox-timeout": String(commandSecs),
		},
		origin: url.origin,
		// The operator's own agent service on this host's network sits at a private address, which
		// ssrfSafeFetch refuses. Its address comes from config, never from a person, so only that path skips it.
		fetch: originScopedFetch(url.origin, localHttp ? (u, init) => fetch(u, init) : undefined),
		progressIsSandboxWait: true,
		callTimeoutMs: callTimeoutMs(commandSecs),
	};
}

/** The person's choices, with "allow" filled in for every sandbox tool they have not set. */
export function withSandboxDefaults(
	policies: Readonly<Record<string, McpToolPolicy>>,
	tools: ServerTool[]
): Record<string, McpToolPolicy> {
	const out: Record<string, McpToolPolicy> = { ...policies };
	for (const t of tools) {
		if (t.server === SANDBOX_SERVER_NAME && out[t.fnName] === undefined) out[t.fnName] = "allow";
	}
	return out;
}

/** What the model is told when the sandbox's tools are offered. */
export const SANDBOX_CLAUSE =
	"The sandbox__ tools run Python 3 (with numpy, pandas and matplotlib) and a shell in a private workspace for this conversation. The workspace has no internet. When a question needs facts and then a calculation, such as counting days to an event, look the facts up with web search first, then compute with sandbox__run_code using the values you found, and give the result. Print every value you need; only printed output comes back. Files the person attached in this conversation are in the workspace under attachments/, by the names they gave them; when asked to analyse one, read it there with code rather than from the message, where a long file is cut short. To save a table the person will open (a spreadsheet or a CSV), call sandbox__write_table with each column's type, money for amounts; it writes money at two decimals. To change a saved table, call sandbox__write_table again rather than rewriting the file with code. Make charts and other files with sandbox__run_code, and round any amount of money it writes to two decimals.";
