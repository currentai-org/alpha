// What a tool's listing says about its MCP App (ext-apps 2026-01-26, "Resource Discovery"), read
// defensively: it is a server's own text, so anything malformed reads as "no app".
import { requestedFields, type ChatDataField } from "$lib/chat/mcpApps/chatData";
import type { McpTool } from "../schema";

export interface AppToolMeta {
	/** The `ui://` resource that shows this tool's result. Absent on a tool that only sets its visibility. */
	resourceUri?: string;
	/** False for a tool kept for its app (`visibility: ["app"]`), which the spec says the model is never offered. */
	forModel: boolean;
	title: string;
	needsInput: boolean;
	/** The chat fields its app asks for. Asking is not getting: see chatData.ts. */
	requests: ChatDataField[];
}

const MAX_TITLE_CHARS = 40;

export function appToolOf(tool: McpTool): AppToolMeta | undefined {
	const ui = tool._meta?.ui;
	const meta = (ui && typeof ui === "object" ? ui : {}) as { resourceUri?: unknown; visibility?: unknown };
	// The flat key is the spec's deprecated spelling, still sent by servers written before it moved.
	const uri = meta.resourceUri ?? tool._meta?.["ui/resourceUri"];
	const resourceUri = typeof uri === "string" && uri.startsWith("ui://") ? uri : undefined;
	const forModel = !Array.isArray(meta.visibility) || meta.visibility.includes("model");
	if (!resourceUri && forModel) return undefined;
	const annotated = (tool.annotations as { title?: unknown } | undefined)?.title;
	const named = [tool.title, annotated].find((t): t is string => typeof t === "string" && t.trim() !== "");
	return {
		...(resourceUri ? { resourceUri } : {}),
		forModel,
		title: (named ?? tool.name.replace(/[_-]+/g, " ")).trim().slice(0, MAX_TITLE_CHARS),
		needsInput: (tool.inputSchema?.required?.length ?? 0) > 0,
		requests: resourceUri ? requestedFields(tool._meta) : [],
	};
}
