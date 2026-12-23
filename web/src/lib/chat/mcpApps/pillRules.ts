// When a plugin's MCP App may sit in the chat as a pill, and what a click on it does. Pure, and shared by
// the server (which enforces it) and the page (which draws it), so the two cannot disagree. Nothing here
// knows about any one plugin.
//
// MCP Apps (ext-apps 2026-01-26) ties an app's UI to a tool call and says nothing about a person opening it.
// The pill is Alpha's own addition: the click stands in for the model's call, under the same per-tool choice
// (Settings → Connectors) and the same confirmation a model's call gets. Every connected plugin's app has one
// unless the person hides it, and whether it can open before the chat has used it is read off its input schema.
import type { McpToolPolicy } from "$lib/chat/mcpToolPolicy";

/** One tool with a UI, as the page needs it to offer a pill. */
export interface McpAppTool {
	/** `server__tool`, the key of the person's choices for it. */
	fnName: string;
	server: string;
	tool: string;
	/** What the pill says. */
	title: string;
	/** The tool has inputs it cannot run without, so a person's click alone cannot start it. */
	needsInput: boolean;
	/** The tool takes inputs, needed or not, so its app opens on what they gave when this chat has it. */
	takesInput: boolean;
	/** The call may change something, or reach outside its server, so it waits for a yes unless always allowed. */
	asks: boolean;
}

/** A finished call to the tool in this chat, kept so its app can be opened on it. */
export interface McpAppCall {
	arguments: Record<string, unknown>;
	result: McpAppResult;
}

/** An MCP CallToolResult, passed to the app as the server sent it. */
export interface McpAppResult {
	content: unknown[];
	structuredContent?: unknown;
	_meta?: Record<string, unknown>;
	isError?: boolean;
	[key: string]: unknown;
}

/** What a click does. `call` runs the tool, `result` opens on what the tool already returned in this chat. */
export type PillAction = "call" | "result";

/**
 * Whether a tool gets a pill here, and what a click on it does; null for no pill.
 *
 * - Never for a tool the person turned off.
 * - A tool that takes inputs opens on the newest result this chat holds: that is what the person has been
 *   reading about, and it runs nothing. With no result, one that can run without inputs is called without them.
 * - A tool with required inputs cannot open cold: it waits until this chat holds a result to show.
 * - A tool that asks first needs a chat to ask in, since its question is stored with the conversation.
 */
export function pillAction(
	tool: Pick<McpAppTool, "needsInput" | "takesInput" | "asks">,
	ctx: { policy: McpToolPolicy; hasResult: boolean; hasConversation: boolean }
): PillAction | null {
	if (ctx.policy === "block") return null;
	if (tool.takesInput && ctx.hasResult) return "result";
	if (tool.needsInput) return null;
	if (mustAsk(tool, ctx.policy) && !ctx.hasConversation) return null;
	return "call";
}

/** Whether a call to the tool waits for the person's yes: the rule a model's call follows (serversKit.ts). */
export function mustAsk(tool: Pick<McpAppTool, "asks">, policy: McpToolPolicy): boolean {
	return tool.asks && policy !== "allow";
}

/** Whether the person has a tool's pill: yes until they hide it. Null is choices that could not be read, and
 *  then none shows, since any might be one they hid. */
export function pillShown(choices: Readonly<Record<string, boolean>> | null, fnName: string): boolean {
	return choices !== null && !(Object.hasOwn(choices, fnName) && choices[fnName] === false);
}

/** The newest finished call to a tool in the chat that kept its result, or undefined. */
export function latestAppCall(
	messages: readonly { mcpCalls?: { server: string; tool: string; outcome: string; app?: McpAppCall }[] }[],
	tool: Pick<McpAppTool, "server" | "tool">
): McpAppCall | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const calls = messages[i].mcpCalls ?? [];
		for (let j = calls.length - 1; j >= 0; j--) {
			const c = calls[j];
			if (c.server === tool.server && c.tool === tool.tool && c.outcome === "ok" && c.app) return c.app;
		}
	}
	return undefined;
}
