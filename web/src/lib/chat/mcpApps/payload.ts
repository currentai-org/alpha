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

export type McpAppOpenResponse = McpAppPayload | McpAppConfirm;

/** A pill as the server lists it. Whether it shows is `pillAction`'s call, on the page's own chat. */
export interface McpAppPillInfo extends McpAppTool {
	policy: McpToolPolicy;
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
