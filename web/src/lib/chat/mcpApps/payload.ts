// What the server hands the page to open one MCP App, and the page's request for it.
import type { ChatDataField } from "./chatData";
import type { McpToolPolicy } from "$lib/chat/mcpToolPolicy";
import type { McpAppCall, McpAppTool } from "./pillRules";

/** The domains an app's resource declares, after cleaning (server/mcp/apps/csp.ts). */
export interface McpAppCsp {
	connectDomains?: string[];
	resourceDomains?: string[];
	frameDomains?: string[];
	baseUriDomains?: string[];
}

export interface McpAppPayload {
	status: "open";
	/** The app's page, exactly as its `ui://` resource holds it. */
	html: string;
	csp: McpAppCsp;
	/** The proxy page's address, on the sandbox origin, carrying this app's policy. */
	sandboxUrl: string;
	toolName: string;
	/** The call the click made. Absent when the app opens on a result the chat already holds. */
	call?: McpAppCall;
	/** The chat fields this app asked for and was granted; empty for every other app. */
	fields: ChatDataField[];
}

/** The tool may change something and nobody has said yes to this call yet: the card to answer. */
export interface McpAppConfirm {
	status: "confirm";
	confirmId: string;
	title: string;
	summary: string;
	deadlineAt: number;
}

/** What an open app asked of its own server (the spec's `tools/call`, `resources/read` and `resources/list`). The
 *  page names the app that asked; the server is that app's, whatever the app sent. */
export type McpAppServerRequest =
	| {
			method: "tools/call";
			name: string;
			arguments: Record<string, unknown>;
			/** The card the person has just said yes to. */
			confirmId?: string;
			/** The page has a question open already, or a no to this tool: refuse rather than ask. */
			quiet?: boolean;
	  }
	| { method: "resources/read"; uri: string }
	| { method: "resources/list"; cursor?: string };

export type McpAppServerResponse = { status: "done"; result: Record<string, unknown> } | McpAppConfirm;

/** Why the server refused an app's request. The page has the words the app is told (appRequests.ts). */
export type McpAppRequestRefusal =
	| "unavailable"
	| "not_offered"
	| "blocked"
	| "needs_conversation"
	| "busy"
	| "not_allowed"
	| "too_long"
	| "too_large"
	| "failed";

export type McpAppOpenResponse = McpAppPayload | McpAppConfirm;

/** An app as the server lists it. Whether it can open is `pillAction`'s call, on the page's own chat. */
export interface McpAppPillInfo extends McpAppTool {
	policy: McpToolPolicy;
	/** The person gave it a pill of its own. */
	pinned: boolean;
	/** The plugin's name: what it calls itself, else the name it was connected under. */
	plugin: string;
	/** The plugin's icon as an inline image; absent when it has none that can be shown. */
	icon?: string;
	/** Alpha's own app, and its extras. Absent for every plugin; the server says so of its own servers only. */
	house?: HouseExtras;
}

/** What an app of Alpha's own may have beyond what MCP Apps gives every app. All of it is optional. */
export interface HouseExtras {
	/** Text on its pill that changes as the chat goes on: which one, of those the page can draw (liveLabels.ts). */
	live?: LiveLabel;
}
export type LiveLabel = "session-usage";

/** The sandbox page's word that the browser refused to run code an app made as it ran. Not part of the standard:
 *  it passes between Alpha's two halves, under the prefix the standard keeps for them. */
export const APP_BLOCKED = "ui/notifications/sandbox-app-blocked";
