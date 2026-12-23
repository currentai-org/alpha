// Agent Client Protocol v1 to Alpha's own events (acp/types.ts). With connection.ts, the only code that
// knows the wire format: moving to v2 means a sibling of this file, not changes past it.
import type {
	AgentCapabilities,
	AuthMethod,
	ContentBlock,
	InitializeResponse,
	SessionConfigOption,
	SessionModeState,
	SessionUpdate,
	ToolCall,
	ToolCallContent,
	ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { cut } from "$lib/chat/acp/view";
import type { ReportedInfo, AgentOption, AgentPart, AgentPlan, AgentSessionEvent, AgentTool, ToolDetail, ToolStatus } from "$lib/chat/acp/types";

/** The option id that stands for session modes, for an agent that has modes and no config options. */
export const MODE_OPTION = "alpha:mode";

const MAX_IMAGE_CHARS = 8_000_000;
// Raster only: an SVG can carry script and remote references.
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TOOL_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

export function partFrom(block: ContentBlock): AgentPart {
	switch (block.type) {
		case "text":
			return { kind: "text", text: cut(block.text) };
		case "image":
			// Only the bytes in the message are shown. A remote `uri` is never fetched: the request itself can leak.
			return IMAGE_TYPES.has(block.mimeType) && block.data && block.data.length <= MAX_IMAGE_CHARS
				? { kind: "image", mimeType: block.mimeType, data: block.data }
				: { kind: "other", label: `an image (${block.mimeType})` };
		case "resource_link":
			return { kind: "link", name: block.title || block.name, uri: block.uri };
		case "resource":
			return { kind: "file", uri: block.resource.uri, text: "text" in block.resource ? cut(block.resource.text) : null };
		case "audio":
			return { kind: "other", label: `audio (${block.mimeType})` };
		default:
			return { kind: "other", label: "content of a type this page does not know" };
	}
}

function detailFrom(content: ToolCallContent): ToolDetail {
	if (content.type === "content") return { kind: "part", part: partFrom(content.content) };
	if (content.type === "diff") {
		return { kind: "diff", path: content.path, oldText: content.oldText == null ? null : cut(content.oldText), newText: cut(content.newText) };
	}
	return { kind: "other", label: content.type === "terminal" ? "terminal output, which this page does not show" : "a result of a type this page does not know" };
}

function rawText(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	return cut(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

/** Only the fields the agent sent: in an update, a missing or null field leaves the earlier value standing. */
export function toolFrom(call: ToolCall | ToolCallUpdate): Partial<AgentTool> & { id: string } {
	const patch: Partial<AgentTool> & { id: string } = { id: call.toolCallId };
	if (call.title != null) patch.title = cut(call.title, 2_000);
	if (call.name != null) patch.name = call.name;
	if (call.kind != null) patch.kind = call.kind;
	if (call.status != null && TOOL_STATUSES.has(call.status)) patch.status = call.status as ToolStatus;
	if (call.content != null) patch.details = call.content.map(detailFrom);
	if (call.locations != null) patch.locations = call.locations.map((l) => ({ path: l.path, ...(l.line != null ? { line: l.line } : {}) }));
	const input = rawText(call.rawInput);
	if (input !== undefined) patch.input = input;
	const output = rawText(call.rawOutput);
	if (output !== undefined) patch.output = output;
	return patch;
}

export function optionsFrom(options: SessionConfigOption[]): AgentOption[] {
	return options.flatMap((o): AgentOption[] => {
		const base = {
			id: o.id,
			name: o.name,
			...(o.description ? { description: o.description } : {}),
			...(o.category ? { category: o.category } : {}),
		};
		if (o.type === "boolean") return [{ ...base, kind: "boolean", value: o.currentValue }];
		if (o.type !== "select") return [];
		const choices = o.options.flatMap((c) =>
			"group" in c
				? c.options.map((v) => ({ value: v.value, name: v.name, ...(v.description ? { description: v.description } : {}), group: c.name }))
				: [{ value: c.value, name: c.name, ...(c.description ? { description: c.description } : {}) }]
		);
		return [{ ...base, kind: "select", value: o.currentValue, choices }];
	});
}

/** A session's settings: its config options, or its modes for an agent that has only those. */
export function settingsFrom(setup: { configOptions?: SessionConfigOption[] | null; modes?: SessionModeState | null }): AgentOption[] {
	if (setup.configOptions) return optionsFrom(setup.configOptions);
	if (!setup.modes) return [];
	return [
		{
			id: MODE_OPTION,
			name: "Mode",
			category: "mode",
			kind: "select",
			value: setup.modes.currentModeId,
			choices: setup.modes.availableModes.map((m) => ({ value: m.id, name: m.name, ...(m.description ? { description: m.description } : {}) })),
		},
	];
}

function planItems(entries: { content: string; status: string }[]): AgentPlan["items"] {
	return entries.map((e) => ({
		text: cut(e.content, 4_000),
		status: e.status === "completed" || e.status === "in_progress" ? e.status : "pending",
	}));
}

/** The event an update stands for, or null for one this page has no place for. */
export function eventFrom(update: SessionUpdate): AgentSessionEvent | null {
	switch (update.sessionUpdate) {
		case "user_message_chunk":
		case "agent_message_chunk":
		case "agent_thought_chunk": {
			const role = update.sessionUpdate === "user_message_chunk" ? "user" : update.sessionUpdate === "agent_message_chunk" ? "agent" : "thought";
			return { type: "chunk", role, ...(update.messageId ? { messageId: update.messageId } : {}), part: partFrom(update.content) };
		}
		case "tool_call":
		case "tool_call_update":
			return { type: "tool", tool: toolFrom(update) };
		case "plan":
			return { type: "plan", plan: { id: "", items: planItems(update.entries) } };
		case "plan_update":
			if (update.plan.type === "items") return { type: "plan", plan: { id: update.plan.planId, items: planItems(update.plan.entries) } };
			if (update.plan.type === "markdown") return { type: "plan", plan: { id: update.plan.planId, items: [], markdown: cut(update.plan.content) } };
			return null;
		case "plan_removed":
			return { type: "planRemoved", id: update.planId };
		case "available_commands_update":
			return {
				type: "commands",
				commands: update.availableCommands.slice(0, 200).map((c) => ({
					name: c.name,
					description: c.description,
					...(c.input && "hint" in c.input && typeof c.input.hint === "string" ? { hint: c.input.hint } : {}),
				})),
			};
		case "current_mode_update":
			return { type: "optionValue", id: MODE_OPTION, value: update.currentModeId };
		case "config_option_update":
			return { type: "options", options: optionsFrom(update.configOptions) };
		case "session_info_update":
			// Omitted means unchanged; null means the title was cleared.
			return update.title === undefined ? null : { type: "title", title: update.title };
		case "usage_update":
			return {
				type: "usage",
				usage: { used: update.used, size: update.size, ...(update.cost ? { cost: { amount: update.cost.amount, currency: update.cost.currency } } : {}) },
			};
		case "notice":
			return {
				type: "notice",
				severity: update.severity === "error" || update.severity === "warning" ? update.severity : "info",
				title: cut(update.title, 500),
				...(update.description ? { description: cut(update.description, 4_000) } : {}),
			};
		default:
			return null;
	}
}

/** Sign-in this page can carry out. A `terminal` method needs an interactive terminal, which Alpha does not offer. */
function usableAuthMethods(methods: AuthMethod[] | undefined): ReportedInfo["authMethods"] {
	return (methods ?? [])
		.filter((m) => ((m as { type?: string }).type ?? "agent") === "agent")
		.map((m) => ({ id: m.id, name: m.name, ...(m.description ? { description: m.description } : {}) }));
}

export function infoFrom(init: InitializeResponse): ReportedInfo {
	const caps: AgentCapabilities = init.agentCapabilities ?? {};
	const session = caps.sessionCapabilities ?? {};
	return {
		reportedName: init.agentInfo?.title || init.agentInfo?.name || null,
		reportedVersion: init.agentInfo?.version ?? null,
		can: {
			image: caps.promptCapabilities?.image === true,
			files: caps.promptCapabilities?.embeddedContext === true,
			history: caps.loadSession === true || Boolean(session.resume),
			remove: Boolean(session.delete),
			rename: Boolean(session.title),
			signOut: Boolean(caps.auth?.logout),
			mcpHttp: caps.mcpCapabilities?.http === true,
		},
		authMethods: usableAuthMethods(init.authMethods),
		signedIn: null,
		accounts: [],
	};
}
