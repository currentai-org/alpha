// How chat reaches the sandbox service: its address, its token, and the headers that name the visitor.
//
// Chat calls the sandbox service for the conversation sandbox's MCP tools (mcp/sandboxServer.ts), for
// files an earlier agent turn produced (the agent-artifact route), and to delete or migrate a
// person's stored agent history (deleteAgentServiceData.ts, migrateAgentTrust.ts). Every one of
// those builds its address and headers here, so the visitor subject the sandbox service keys its
// workdirs and history on is derived one way.

import { createHmac } from "node:crypto";
import { config } from "$lib/chat/server/config";
import { selfHostEdition } from "$lib/chat/server/edition";
import { isPrivateHostname } from "$lib/chat/server/urlSafety";

/** The configured agent service address, or "" when none is configured. */
export function agentServiceUrl(): string {
	return ((Reflect.get(config, "SANDBOX_URL") as string | undefined) ?? "").trim();
}

/** The key the compose stacks' sandbox profile leaves web to sign its own tokens with, or "". */
function agentServiceKey(): string {
	return ((Reflect.get(config, "AGENT_SERVICE_KEY") as string | undefined) ?? "").trim();
}

/** A token set in AGENT_SERVICE_TOKEN, as the operator minted it, or "". */
export function configuredAgentServiceToken(): string {
	return ((Reflect.get(config, "AGENT_SERVICE_TOKEN") as string | undefined) ?? "").trim();
}

/** How long a token minted from AGENT_SERVICE_KEY is good for, and how early the next one is minted. */
const MINTED_TOKEN_SECONDS = 300;
const REMINT_BEFORE_SECONDS = 60;
let minted: { key: string; token: string; exp: number } | null = null;

/**
 * An HS256 JWT (RFC 7519) for the sandbox service: `{"sub":"alpha-web"}` with an `exp` five minutes on, signed
 * with `key`, the key the service verifies with. One token is reused until a minute before it expires.
 */
export function mintAgentServiceToken(key: string, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
	const fresh = minted && minted.exp - REMINT_BEFORE_SECONDS > nowSeconds && minted.exp <= nowSeconds + MINTED_TOKEN_SECONDS;
	if (minted && fresh && minted.key === key) return minted.token;
	const exp = nowSeconds + MINTED_TOKEN_SECONDS;
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const signingInput = `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: "alpha-web", exp })}`;
	const token = `${signingInput}.${createHmac("sha256", key).update(signingInput).digest("base64url")}`;
	minted = { key, token, exp };
	return token;
}

/**
 * The bearer token for the agent service, or "" when the service's own auth is disabled. With AGENT_SERVICE_KEY
 * set (the compose stacks' sandbox profile) it is a token minted here that expires within minutes; otherwise the
 * token the operator set in AGENT_SERVICE_TOKEN.
 */
export function agentServiceToken(): string {
	const key = agentServiceKey();
	return key ? mintAgentServiceToken(key) : configuredAgentServiceToken();
}

/**
 * May the agent service be reached over plain http at this address? Only on the stack's own network: a
 * single-label compose service name (`agent`), localhost, or a loopback or private IP literal. Anywhere
 * else the bearer token would cross the internet in cleartext.
 */
export function agentHttpHostIsLocal(url: URL): boolean {
	const host = url.hostname;
	const singleLabel = host.length > 0 && !host.includes(".") && !host.includes(":") && !host.startsWith("[");
	return singleLabel || isPrivateHostname(host);
}

/**
 * Refuses to start a self-host edition whose SANDBOX_URL is plain http to a host off its own
 * network (agentHttpHostIsLocal): its token would go in cleartext on every sandbox call.
 * Called once from server init.
 */
export function assertAgentServiceAddressAtBoot(): void {
	if (!selfHostEdition()) return;
	const raw = agentServiceUrl();
	if (!raw) return;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return;
	}
	if (url.protocol === "http:" && !agentHttpHostIsLocal(url)) {
		throw new Error(
			`SANDBOX_URL is plain http to ${url.hostname}, a host off this stack's network, so the agent token would be sent in cleartext. Use https, or the stack's own agent service (http://agent:8731).`
		);
	}
}

/**
 * Derive the `X-Agent-Subject` value: per-visitor attribution under one shared service token.
 *
 * One static service token stands for every visitor, so on its own sandbox service sees this
 * deployment, not a person. The subject names the visitor inside that caller; the sandbox service keys
 * session workdirs and stored history on it. It is self-asserted, and the sandbox service checks the
 * authenticated caller first, so forging it buys nothing beyond the caller's own allowance.
 *
 * It is keyed because both possible inputs are unsafe to send in the clear or as a bare digest:
 * `locals.sessionId` is the session cookie value, and the signed-in `_id` is email-derived, so an
 * unkeyed digest would let anyone holding the sandbox service's tables test a guessed address offline. The
 * service token is the key; both sides already share it and neither logs it. An absent key returns ""
 * and the caller omits the header rather than send that oracle.
 *
 * Where web mints its tokens from AGENT_SERVICE_KEY, that key signs the subject too: a minted token changes
 * every few minutes, and a subject keyed on it would give the conversation a new, empty sandbox each time.
 *
 * HMAC-SHA256 truncated to 128 bits: the standard keyed digest, not length-extendable.
 */
export function deriveAgentSubject(token: string, visitor: string): string {
	if (!token || !visitor) return "";
	return createHmac("sha256", agentServiceKey() || token).update(`agent-subject:${visitor}`).digest("hex").slice(0, 32);
}

/**
 * The headers every call to the sandbox service on a visitor's behalf carries: the deployment's token, the
 * visitor's subject (from the same `locals` fields every caller uses, so the sandbox, the artifact
 * route and the history wipe agree on whose workdir is whose), and whether the visitor has an account.
 */
export function agentServiceHeaders(
	apiKey: string,
	locals: App.Locals | undefined
): Record<string, string> {
	const headers: Record<string, string> = {};
	if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
	const visitor = locals?.user?._id?.toString() ?? locals?.sessionId ?? "";
	const subject = deriveAgentSubject(apiKey, visitor);
	if (subject) headers["x-agent-subject"] = subject;
	// The subject is a hash, so the sandbox service cannot tell an account from a guest without this.
	if (locals?.user?._id) headers["x-agent-account"] = "user";
	return headers;
}

/** A self-host with no agent service: setup.sh's agent choice was not taken and the operator set no
 *  SANDBOX_URL of their own. Chat then has no sandbox, so it can't run code, read or write files,
 *  or queue a long task, however much a person asks. */
export function selfHostWithoutAgent(): boolean {
	return selfHostEdition() && !agentServiceUrl();
}
