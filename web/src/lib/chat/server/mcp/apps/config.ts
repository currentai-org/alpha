// Whether MCP App pills are on for this request, and where an app's UI is framed.
//
// The `mcp-app-pills` flag is the switch. MCP_APPS_SANDBOX_ORIGIN is only what it needs to run: the MCP Apps
// spec has a web host put an app's UI behind a proxy page on a different origin from its own, so an app can
// never reach the chat's cookies, storage or page. With the flag on and no such origin, no pill is offered.
import { config } from "$lib/chat/server/config";
import { flagEnabledOr } from "$lib/chat/server/flags";
import { CHAT_API_PATH } from "$lib/chat/paths";
import { logger } from "$lib/chat/server/logger";

/** PostHog flag key. Owner: chat. Off by default everywhere, self-host included. */
export const MCP_APP_PILLS_FLAG = "mcp-app-pills";

/** The one path the sandbox origin serves; a reserved path, so it is the same on every surface. */
export const SANDBOX_PATH = `${CHAT_API_PATH}/mcp-apps/sandbox`;

let warned: string | undefined;

/**
 * The origin apps are framed from, or null when it is unset or would not isolate anything. `appOrigin` is
 * this installation's own address (PUBLIC_ORIGIN), which the proxy page also needs, to answer no other page.
 */
export function sandboxOriginFrom(raw: string | undefined, appOrigin: string | undefined): string | null {
	const text = raw?.trim();
	const app = appOrigin?.trim();
	if (!text || !app || !URL.canParse(text) || !URL.canParse(app)) return null;
	const sandbox = new URL(text);
	if (sandbox.protocol !== "https:" && sandbox.protocol !== "http:") return null;
	// Cookies ignore the port, so another port of the same host would still be sent this site's session.
	if (sandbox.hostname === new URL(app).hostname) return null;
	return sandbox.origin;
}

export function appOrigin(): string | null {
	const raw = config.PUBLIC_ORIGIN?.trim();
	return raw && URL.canParse(raw) ? new URL(raw).origin : null;
}

export function mcpAppsSandboxOrigin(): string | null {
	return sandboxOriginFrom(Reflect.get(config, "MCP_APPS_SANDBOX_ORIGIN") as string | undefined, config.PUBLIC_ORIGIN);
}

/** The sandbox origin when this request's account has pills, else null: the gate every entry point reads. */
export function mcpAppsFor(): { sandboxOrigin: string } | null {
	if (!flagEnabledOr(MCP_APP_PILLS_FLAG, () => false)) return null;
	const sandboxOrigin = mcpAppsSandboxOrigin();
	if (sandboxOrigin) return { sandboxOrigin };
	if (warned !== "unset") {
		warned = "unset";
		logger.warn(
			{ leg: "mcp-apps" },
			"[mcp-apps] the flag is on, but MCP_APPS_SANDBOX_ORIGIN is unset or on the same host as PUBLIC_ORIGIN; no app pill is offered"
		);
	}
	return null;
}
