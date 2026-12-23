// Keeping a finished tool call whole, so an MCP App that takes inputs can be opened on its result.
//
// Every other call keeps its name, outcome and time and nothing of what it said (serversKit.ts). This is the
// exception an app needs, so it is held to exactly the tools that have one, take inputs, and whose app the person
// has not turned off. Unpinning an app is not turning it off: it stays in the list, so it still needs its result.
import { logger } from "$lib/chat/server/logger";
import { appChoice, type McpAppCall, type McpAppResult } from "$lib/chat/mcpApps/pillRules";
import type { ServerTool } from "../serverTools";
import { readMcpAppChoices } from "./choices";

/** The most of one call kept with an answer. Past it nothing is kept, and the app cannot open on that call:
 *  a cut result would show an app wrong data. */
const MAX_KEPT_CHARS = 64_000;

export function keptAppCall(args: Record<string, unknown>, result: McpAppResult): McpAppCall | undefined {
	const call: McpAppCall = { arguments: args, result };
	const chars = JSON.stringify(call).length;
	if (chars <= MAX_KEPT_CHARS) return call;
	logger.info({ leg: "mcp-apps", chars }, "[mcp-apps] a tool result is too long to keep for its app; its app cannot open on it");
	return undefined;
}

/** The tools whose calls this turn keeps: those with inputs and an app the person has not turned off. */
export async function keptAppTools(
	tools: readonly ServerTool[],
	locals: App.Locals | undefined,
	read: typeof readMcpAppChoices = readMcpAppChoices
): Promise<Set<string>> {
	const candidates = tools.filter((t) => t.app?.resourceUri && t.app.takesInput);
	if (candidates.length === 0) return new Set();
	const { pills } = await read(locals);
	return new Set(candidates.filter((t) => appChoice(pills, t.fnName) !== "off").map((t) => t.fnName));
}
