// The one reducer for an agent session: the server keeps a view with it, and the page applies the same
// events to its own copy, so a reload and a live page show the same thing.
import type { AgentEntry, AgentPart, AgentSessionEvent, AgentSessionView, AgentTool } from "./types";

export const MAX_ENTRIES = 1_000;
/** The most text one message or tool field keeps. An agent can stream without end. */
export const MAX_TEXT = 200_000;

export function emptyView(id: string): AgentSessionView {
	return {
		id,
		title: null,
		entries: [],
		dropped: 0,
		plans: [],
		commands: [],
		options: [],
		usage: null,
		running: false,
		stopping: false,
		permissions: [],
		inputs: [],
	};
}

export function cut(text: string, max = MAX_TEXT): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;
}

function appendPart(parts: AgentPart[], part: AgentPart): AgentPart[] {
	const last = parts.at(-1);
	if (part.kind !== "text" || last?.kind !== "text") return [...parts, part];
	if (last.text.length >= MAX_TEXT) return parts;
	return [...parts.slice(0, -1), { kind: "text", text: cut(last.text + part.text) }];
}

function push(view: AgentSessionView, entry: AgentEntry): AgentSessionView {
	const entries = [...view.entries, entry];
	const over = Math.max(0, entries.length - MAX_ENTRIES);
	return { ...view, entries: over ? entries.slice(over) : entries, dropped: view.dropped + over };
}

function chunk(view: AgentSessionView, event: Extract<AgentSessionEvent, { type: "chunk" }>): AgentSessionView {
	const last = view.entries.at(-1);
	// A new message id starts a new message; a missing one continues whatever this role was saying.
	const continues =
		last?.type === "message" &&
		last.role === event.role &&
		(event.messageId === undefined || last.messageId === undefined || last.messageId === event.messageId);
	if (!continues) {
		return push(view, {
			type: "message",
			role: event.role,
			...(event.messageId ? { messageId: event.messageId } : {}),
			parts: appendPart([], event.part),
		});
	}
	const messageId = last.messageId ?? event.messageId;
	const grown: AgentEntry = { ...last, ...(messageId ? { messageId } : {}), parts: appendPart(last.parts, event.part) };
	return { ...view, entries: [...view.entries.slice(0, -1), grown] };
}

function tool(view: AgentSessionView, patch: Partial<AgentTool> & { id: string }): AgentSessionView {
	const at = view.entries.findLastIndex((e) => e.type === "tool" && e.tool.id === patch.id);
	if (at < 0) {
		return push(view, {
			type: "tool",
			tool: { title: "", kind: "other", status: "pending", details: [], locations: [], ...patch },
		});
	}
	return {
		...view,
		entries: view.entries.map((e, i) => (i === at && e.type === "tool" ? { type: "tool", tool: { ...e.tool, ...patch } } : e)),
	};
}

export function applyEvent(view: AgentSessionView, event: AgentSessionEvent): AgentSessionView {
	switch (event.type) {
		case "chunk":
			return chunk(view, event);
		case "tool":
			return tool(view, event.tool);
		case "plan": {
			const known = view.plans.some((p) => p.id === event.plan.id);
			return { ...view, plans: known ? view.plans.map((p) => (p.id === event.plan.id ? event.plan : p)) : [...view.plans, event.plan] };
		}
		case "planRemoved":
			return { ...view, plans: view.plans.filter((p) => p.id !== event.id) };
		case "commands":
			return { ...view, commands: event.commands };
		case "options":
			return { ...view, options: event.options };
		case "optionValue":
			return {
				...view,
				options: view.options.map((o) => (o.id === event.id && o.kind === "select" ? { ...o, value: event.value } : o)),
			};
		case "title":
			return { ...view, title: event.title };
		case "usage":
			return { ...view, usage: event.usage };
		case "notice": {
			const { type, severity, title, description } = event;
			return push(view, { type, severity, title, ...(description ? { description } : {}) });
		}
		case "turn":
			return { ...view, running: true, stopping: false };
		case "stopping":
			return { ...view, stopping: true };
		case "stop":
			return { ...push(view, { type: "stop", reason: event.reason }), running: false, stopping: false, permissions: [], inputs: [] };
		case "permission":
			return { ...view, permissions: [...view.permissions, event.ask] };
		case "permissionDone":
			return { ...view, permissions: view.permissions.filter((p) => p.id !== event.id) };
		case "input":
			return { ...view, inputs: [...view.inputs, event.ask] };
		case "inputDone":
			return { ...view, inputs: view.inputs.filter((p) => p.id !== event.id) };
	}
}
