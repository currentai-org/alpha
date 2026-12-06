// OAuth clients the operator registered by hand, for MCP servers whose authorization server offers no
// dynamic client registration. GitHub's hosted server (issuer https://github.com/login/oauth) and Slack's
// (https://mcp.slack.com) publish no registration_endpoint, so a person can sign in to them only through
// an app the operator created there. MCP_OAUTH_CLIENTS holds those apps as JSON, one entry per issuer:
//
//   [{"issuer":"https://github.com/login/oauth","client_id":"…","client_secret":"…","scope":"read:user repo"}]
//
// The secret stays in the environment and is never written to a server's row. `scope` replaces the
// scopes the server's metadata lists, which for GitHub include write scopes nobody asked for.
import { config } from "$lib/chat/server/config";
import { logger } from "$lib/chat/server/logger";

export interface OperatorClient {
	issuer: string;
	client_id: string;
	client_secret?: string;
	scope?: string;
}

/** Issuers compare equal across one trailing slash, as the SDK compares them. */
const sameIssuer = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

let parsed: { raw: string; clients: OperatorClient[] } | undefined;

/** The operator's clients; a value that does not parse is logged (without its text) and counts as none. */
export function operatorClients(raw = config.MCP_OAUTH_CLIENTS ?? ""): OperatorClient[] {
	if (parsed?.raw === raw) return parsed.clients;
	let clients: OperatorClient[] = [];
	if (raw.trim()) {
		try {
			const value: unknown = JSON.parse(raw);
			if (!Array.isArray(value)) throw new Error("not a JSON array");
			clients = value.map((v, i) => {
				const e = v as Partial<OperatorClient>;
				if (typeof e?.issuer !== "string" || typeof e.client_id !== "string" || !e.issuer || !e.client_id) {
					throw new Error(`entry ${i} needs a string issuer and client_id`);
				}
				return {
					issuer: e.issuer,
					client_id: e.client_id,
					...(typeof e.client_secret === "string" && e.client_secret ? { client_secret: e.client_secret } : {}),
					...(typeof e.scope === "string" && e.scope.trim() ? { scope: e.scope.trim() } : {}),
				};
			});
		} catch (e) {
			// The message names the shape problem only; the value holds secrets.
			logger.error(
				{ leg: "mcp-oauth", err: e instanceof SyntaxError ? "not JSON" : e instanceof Error ? e.message : "unreadable" },
				"[mcp-oauth] MCP_OAUTH_CLIENTS is unreadable, so no operator client is used"
			);
			clients = [];
		}
	}
	parsed = { raw, clients };
	return clients;
}

/** The operator's client for one authorization server, if they registered one. */
export function operatorClientFor(issuer: string, raw?: string): OperatorClient | undefined {
	return operatorClients(raw).find((c) => sameIssuer(c.issuer, issuer));
}

/** The SDK's error for an authorization server with no registration endpoint and no client of ours. */
export function isNoRegistrationError(e: unknown): boolean {
	return e instanceof Error && e.message.includes("does not support dynamic client registration");
}
