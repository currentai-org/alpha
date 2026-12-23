// Operator-configured MCP servers. The operator's list (operatorServerList.ts, seeded from `MCP_SERVERS`) is a JSON list of
// `{ name, url, headers: { HeaderName: "ENV_VAR_NAME" }, pins?: { toolName: "<sha256>" } }`: the JSON names which env var holds each
// header's value and never the value itself, so a secret lives in Doppler like every other secret and
// the list can be read in a log or a ticket without leaking one.
//
// This list is the flag-gated source of MCP tools, offered through the tool loop.
import { config } from "$lib/chat/server/config";
import { flagEnabledOr } from "$lib/chat/server/flags";
import { logger } from "$lib/chat/server/logger";
import { isValidUrl, isValidUrlStrict, ssrfSafeFetch, ssrfStrictFetch } from "$lib/chat/server/urlSafety";
import { readOperatorServerList } from "./operatorServerList";
import type { HouseExtras } from "$lib/chat/mcpApps/payload";

/** PostHog flag key. Owner: chat. Gates whether configured servers' tools are offered at all. */
export const MCP_SERVERS_FLAG = "mcp-servers";

/** Whether this request's account gets the configured servers' tools. Off by default: a feature
 *  that can change a setting on someone's behalf defaults closed. */
export function mcpServersEnabled(): boolean {
	return flagEnabledOr(MCP_SERVERS_FLAG, () => false);
}

export type McpServerConfig = {
	/** Short, unique, and the prefix of every tool name this server contributes. */
	name: string;
	url: string;
	/** Header name to resolved value. Sent to this server's own origin and nowhere else. */
	headers: Record<string, string>;
	/** The server's origin, the only one its headers may reach. */
	origin: string;
	/** The fetch this server's transport uses. Origin-scoped (originScopedFetch). */
	fetch: FetchLike;
	/** Tool name to the SHA-256 the operator approved. When set, only tools whose current
	 *  listing hashes to its pin are offered; see `toolSha256` in serverTools.ts. */
	pins?: Record<string, string>;
	/** This server's MCP progress on a call means it is waiting for a free sandbox (the sandbox service's
	 *  /mcp/ on a full host), so the live line says so while the call is pending. */
	progressIsSandboxWait?: boolean;
	/** Most one call may take, past the SDK's 60 s default. The sandbox may wait about a minute for a slot. */
	callTimeoutMs?: number;
	/** A configured server's tools are offered to signed-in people's turns only, unless the operator sets
	 *  `"guests": true` on its MCP_SERVERS entry (or DATASETTE_GUESTS=true for DATASETTE_MCP_URL's). */
	guests?: boolean;
	/** Set on every server configuredMcpServers returns: the operator's, which the guest rule covers. A mark
	 *  rather than object identity, so a configuration re-read mid-turn cannot let one through. */
	operator?: true;
	/** Alpha's own server, answered in-process (apps/house.ts), and what its app may have beyond any plugin's.
	 *  Set in code alone: no configuration, stored row or listing is read for it, so no plugin can claim it. */
	house?: HouseExtras;
	/** Set when one address lists different text, by language: its listings are cached apart. */
	variant?: string;
};

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

// Lower-case, starts with a letter, short: it becomes the `server__` prefix of a function name, and
// OpenAI-compatible hosts cap a function name at 64 characters of [a-zA-Z0-9_-].
export const NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
// RFC 9110 token characters, the only legal header-name spelling.
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// An env var name. A value that looks like a secret ("Bearer abc…") fails this, which is the point.
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Wraps `base` so a request, and every redirect hop after it, may only go to `origin`. A hop to any
 * other origin throws before anything is sent, so the server's headers never reach a host the operator
 * did not name. Redirects are followed here with `redirect: "manual"` on each hop, because a fetch that
 * follows on its own would carry the headers across before this code could look at the target.
 */
export function originScopedFetch(origin: string, base: FetchLike = ssrfSafeFetch): FetchLike {
	return async (input, init) => {
		let url = new URL(String(input));
		let current: RequestInit | undefined = init;
		for (let hop = 0; ; hop++) {
			if (url.origin !== origin) {
				throw new Error(`[mcp-servers] refused a request to ${url.origin}: this server's headers go only to ${origin}`);
			}
			const res = await base(url, { ...current, redirect: "manual" });
			if (!REDIRECTS.has(res.status)) return res;
			if (hop >= MAX_REDIRECTS) throw new Error("[mcp-servers] too many redirects");
			const location = res.headers.get("location");
			if (!location) throw new Error("[mcp-servers] redirect without a Location header");
			url = new URL(location, url);
			// Per the fetch spec: 303, and 301/302 on a POST, become a bodiless GET.
			const method = (current?.method ?? "GET").toUpperCase();
			if (res.status === 303 || ([301, 302].includes(res.status) && method === "POST")) {
				current = { ...current, method: "GET", body: undefined };
			}
		}
	};
}

type ParseDeps = {
	env?: (name: string) => string | undefined;
	validUrl?: (url: string) => boolean;
	baseFetch?: FetchLike;
	/** For an entry added in /admin (`"admin": true`): the URL rule and fetch that refuse private networks. */
	validUrlStrict?: (url: string) => boolean;
	strictFetch?: FetchLike;
};

/**
 * Parses `raw` into usable servers. A malformed list yields none; a bad entry is dropped on its own.
 * Every drop is logged loudly by reason, because an operator who set the list expects the tools and a
 * quiet drop reads exactly like "the model chose not to call them".
 */
export function parseMcpServers(raw: string | undefined, deps: ParseDeps = {}): McpServerConfig[] {
	const text = raw?.trim();
	if (!text) return [];
	const env = deps.env ?? ((n: string) => (Reflect.get(config, n) as string | undefined) ?? process.env[n]);
	const validUrl = deps.validUrl ?? isValidUrl;
	let list: unknown;
	try {
		list = JSON.parse(text);
	} catch {
		logger.error({ leg: "mcp-servers" }, "[mcp-servers] MCP_SERVERS is not valid JSON; no servers are offered");
		return [];
	}
	if (!Array.isArray(list)) {
		logger.error({ leg: "mcp-servers" }, "[mcp-servers] MCP_SERVERS must be a JSON list; no servers are offered");
		return [];
	}
	const out: McpServerConfig[] = [];
	const seen = new Set<string>();
	list.forEach((entry, index) => {
		const drop = (reason: string) =>
			logger.error({ leg: "mcp-servers", index, reason }, "[mcp-servers] server entry dropped");
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return drop("not an object");
		const { name, url, headers, pins, guests, admin } = entry as Record<string, unknown>;
		if (typeof name !== "string" || !NAME_RE.test(name)) return drop("name must match [a-z][a-z0-9-]{0,23}");
		if (seen.has(name)) return drop(`duplicate name ${name}`);
		// An entry added in /admin is held to a public address, here and on every connection; one from MCP_SERVERS
		// may sit on the deployment's own 10.0.0.0/8 network.
		const strict = admin === true;
		const urlOk = strict ? (deps.validUrlStrict ?? isValidUrlStrict) : validUrl;
		if (typeof url !== "string" || !urlOk(url)) return drop(`${name}: url is not a safe https URL`);
		const resolved: Record<string, string> = {};
		if (headers !== undefined) {
			if (!headers || typeof headers !== "object" || Array.isArray(headers)) return drop(`${name}: headers must be an object`);
			for (const [header, envName] of Object.entries(headers as Record<string, unknown>)) {
				if (!HEADER_NAME_RE.test(header)) return drop(`${name}: bad header name`);
				if (typeof envName !== "string" || !ENV_NAME_RE.test(envName))
					return drop(`${name}: header ${header} must name an env var, not carry a value`);
				const value = env(envName)?.trim();
				if (!value) return drop(`${name}: env var ${envName} for header ${header} is unset`);
				resolved[header] = value;
			}
		}
		let pinned: Record<string, string> | undefined;
		if (pins !== undefined) {
			// A malformed pin drops the whole server rather than the one tool: an operator who pinned
			// meant "nothing unapproved", and offering the server unpinned would quietly undo that.
			if (!pins || typeof pins !== "object" || Array.isArray(pins)) return drop(`${name}: pins must be an object`);
			pinned = {};
			for (const [tool, sha] of Object.entries(pins as Record<string, unknown>)) {
				if (typeof sha !== "string" || !SHA256_RE.test(sha))
					return drop(`${name}: pin for ${tool} must be a lower-case hex SHA-256`);
				pinned[tool] = sha;
			}
		}
		if (guests !== undefined && typeof guests !== "boolean") return drop(`${name}: guests must be true or false`);
		const origin = new URL(url).origin;
		seen.add(name);
		out.push({
			name,
			url,
			headers: resolved,
			origin,
			fetch: originScopedFetch(origin, strict ? (deps.strictFetch ?? ssrfStrictFetch) : deps.baseFetch),
			...(pinned ? { pins: pinned } : {}),
			...(guests ? { guests: true } : {}),
		});
	});
	return out;
}

/** The prefix of the tools a Datasette named by DATASETTE_MCP_URL offers: `datasette__execute_sql`. */
export const DATASETTE_SERVER_NAME = "datasette";

/**
 * The Datasette the operator names in `DATASETTE_MCP_URL`, as one more configured server: its
 * datasette-mcp endpoint, whose tools list the databases, read a schema and run one read-only SELECT.
 * The self-host `data` compose profile runs one at http://datasette:8001/-/mcp. The operator names this
 * address on its own network, so a private http one, which MCP_SERVERS's https rule would refuse: it
 * takes the plain fetch, held to its own origin across redirects, as the Google connector's does. No
 * header is sent. Null when unset; a value that is not an http(s) URL is logged and left out. `guests`
 * comes from DATASETTE_GUESTS=true, this server's spelling of an MCP_SERVERS entry's `"guests": true`.
 */
export function datasetteServer(raw: string | undefined, baseFetch: FetchLike = fetch, guests = false): McpServerConfig | null {
	const text = raw?.trim();
	if (!text) return null;
	const url = URL.canParse(text) ? new URL(text) : null;
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
		logger.error({ leg: "mcp-servers", server: DATASETTE_SERVER_NAME }, "[mcp-servers] DATASETTE_MCP_URL is not an http(s) URL; Datasette is not offered");
		return null;
	}
	return {
		name: DATASETTE_SERVER_NAME,
		url: url.href,
		headers: {},
		origin: url.origin,
		fetch: originScopedFetch(url.origin, baseFetch),
		...(guests ? { guests: true } : {}),
	};
}

/**
 * Whether this turn may reach a configured server. An operator's server can hold their own data or act on
 * their own account, and what a call returns shows in the answer and in X-ray, so a signed-in person's turn
 * gets it and a guest's only when the operator marked it `guests`, saying it is for anyone who can open the
 * chat.
 */
export function configuredServerOpenTo(server: McpServerConfig, locals: { user?: { _id?: unknown } } | undefined): boolean {
	return Boolean(locals?.user?._id) || server.guests === true;
}

let cached:
	| { listText: string; datasette: string | undefined; datasetteGuests: boolean; servers: McpServerConfig[] }
	| undefined;

/** The deployment's configured servers: the operator's list (operatorServerList.ts, which MCP_SERVERS seeds on a
 *  fresh database and /admin edits after that), then the Datasette `DATASETTE_MCP_URL` names. Parsed once per
 *  distinct set of values, so an /admin change reaches the next turn. */
export async function configuredMcpServers(): Promise<McpServerConfig[]> {
	const listText = JSON.stringify((await readOperatorServerList()).servers);
	const datasette = Reflect.get(config, "DATASETTE_MCP_URL") as string | undefined;
	const datasetteGuests = (Reflect.get(config, "DATASETTE_GUESTS") as string | undefined)?.trim() === "true";
	if (cached && cached.listText === listText && cached.datasette === datasette && cached.datasetteGuests === datasetteGuests)
		return cached.servers;
	const servers = parseMcpServers(listText);
	const data = datasetteServer(datasette, fetch, datasetteGuests);
	if (data && servers.some((s) => s.name === data.name)) {
		logger.error({ leg: "mcp-servers", server: data.name }, "[mcp-servers] the operator's list already names a server datasette; DATASETTE_MCP_URL is left out");
	} else if (data) {
		servers.push(data);
	}
	for (const s of servers) s.operator = true;
	cached = { listText, datasette, datasetteGuests, servers };
	return cached.servers;
}
