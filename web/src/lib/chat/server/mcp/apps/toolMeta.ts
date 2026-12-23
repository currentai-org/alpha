// What a tool's listing says about its MCP App (ext-apps 2026-01-26, "Resource Discovery"), read
// defensively: it is a server's own text, so anything malformed reads as "no app". These standard fields are
// all a plugin needs for a pill; nothing here is Alpha's own except `requests`, which is optional.
import { requestedFields, type ChatDataField } from "$lib/chat/mcpApps/chatData";
import type { McpTool } from "../schema";
import { pickIcon } from "./icon";

export interface AppToolMeta {
	/** The `ui://` resource that shows this tool's result. Absent on a tool that only sets its visibility. */
	resourceUri?: string;
	/** False for a tool kept from the model (`visibility: ["app"]`), which the spec says it is never offered. */
	forModel: boolean;
	/** False for a tool kept from apps (`visibility: ["model"]`): a call to it from one is refused. */
	forApp: boolean;
	/** A person may open its app. False for a tool that is only its app's own helper. */
	forPerson: boolean;
	title: string;
	/** What the plugin calls itself, when it says. */
	plugin?: string;
	/** Its icon, the tool's before the server's: an inline image, or an address icon.ts may read. */
	icon?: string;
	/** The tool takes inputs at all, so a result the chat holds may show something a call without them would not. */
	takesInput: boolean;
	/** The arguments a click can call the tool with: none, or a required input's own default. Absent when it needs
	 *  an input the schema gives no value for, so its app opens only on a result. */
	coldArguments?: Record<string, unknown>;
	/** The chat fields its app asks for. Asking is not getting: see chatData.ts. */
	requests: ChatDataField[];
}

const MAX_TITLE_CHARS = 40;
/** The draft spec's entrypoints: ways a person may open the app without the model, whatever its visibility. */
const ENTRYPOINTS = new Set(["global", "thread"]);

const text = (raw: unknown): string => (typeof raw === "string" ? raw.trim().slice(0, MAX_TITLE_CHARS) : "");

export function appToolOf(
	tool: McpTool,
	about?: { title?: unknown; name?: unknown; icons?: unknown }
): AppToolMeta | undefined {
	const ui = tool._meta?.ui;
	const meta = (ui && typeof ui === "object" ? ui : {}) as { resourceUri?: unknown; visibility?: unknown; entrypoints?: unknown };
	// The flat key is the spec's deprecated spelling, still sent by servers written before it moved.
	const uri = meta.resourceUri ?? tool._meta?.["ui/resourceUri"];
	const resourceUri = typeof uri === "string" && uri.startsWith("ui://") ? uri : undefined;
	const forModel = !Array.isArray(meta.visibility) || meta.visibility.includes("model");
	const forApp = !Array.isArray(meta.visibility) || meta.visibility.includes("app");
	if (!resourceUri && forModel && forApp) return undefined;
	const launchable = Array.isArray(meta.entrypoints) && meta.entrypoints.some((e) => ENTRYPOINTS.has((e as { type?: string } | null)?.type ?? ""));
	// MCP's own order for a display name: the title, and where there is none, the name.
	const title = text(tool.title) || text(tool.annotations?.title) || text(tool.name.replace(/[_-]+/g, " "));
	const plugin = text(about?.title) || text(about?.name);
	const icon = pickIcon(tool.icons) ?? pickIcon(about?.icons);
	const coldArguments = coldArgumentsOf(tool.inputSchema);
	return {
		...(resourceUri ? { resourceUri } : {}),
		...(plugin ? { plugin } : {}),
		...(icon ? { icon } : {}),
		forModel,
		forApp,
		forPerson: forModel || launchable,
		title,
		takesInput: !coldArguments || Object.keys(tool.inputSchema?.properties ?? {}).length > 0,
		...(coldArguments ? { coldArguments } : {}),
		requests: resourceUri ? requestedFields(tool._meta) : [],
	};
}

/** The arguments the schema accepts from someone who gave none, or undefined when there are none it would. */
function coldArgumentsOf(schema: McpTool["inputSchema"]): Record<string, unknown> | undefined {
	const args: Record<string, unknown> = {};
	const properties = schema?.properties ?? {};
	/** True when `part` is met by nothing but defaults, which it then puts in `args`. */
	const met = (part: unknown): boolean => {
		const s = (part && typeof part === "object" ? part : {}) as { [k in "required" | "anyOf" | "oneOf" | "allOf"]?: unknown };
		for (const name of Array.isArray(s.required) ? s.required : []) {
			const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
			if (!property || typeof property !== "object" || !("default" in property)) return false;
			args[name] = property.default;
		}
		return (
			[s.anyOf, s.oneOf].every((parts) => !Array.isArray(parts) || parts.length === 0 || parts.some(met)) &&
			(!Array.isArray(s.allOf) || s.allOf.every(met))
		);
	};
	return met(schema) ? args : undefined;
}
