// Pi's agent loop as an Open Responses stream (https://www.openresponses.org/specification).
//
// A spike: it tests whether a stock client of the standard (LibreChat, Open WebUI) can drive Pi with no
// Alpha UI code in between. It maps one `agentLoop` event stream onto the spec's events and items, and
// the spec's input items onto Pi's messages. Nothing here knows about HTTP.
//
// A tool Pi runs on the server is a hosted tool in the spec's terms, so it appears as one `alpha:tool_call`
// item (call, status and result), the implementor-prefixed type the spec asks for. It is never a
// `function_call`: that item tells the client to run the tool itself, and LibreChat's agent loop answers a
// name it does not know with "Tool not found" and sends that back as the result.

import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";

type Json = Record<string, unknown>;

/** The request fields a response object echoes back. */
export interface ResponseShell {
	id: string;
	model: string;
	instructions: string | null;
	createdAt: number;
	tools?: unknown[];
}

type Item = Json & { id: string; type: string; status: string };

function responseObject(shell: ResponseShell, status: string, output: Item[], extra: Json = {}): Json {
	return {
		id: shell.id,
		object: "response",
		created_at: shell.createdAt,
		completed_at: null,
		status,
		incomplete_details: null,
		model: shell.model,
		previous_response_id: null,
		instructions: shell.instructions,
		output,
		error: null,
		tools: shell.tools ?? [],
		tool_choice: "auto",
		truncation: "disabled",
		parallel_tool_calls: true,
		text: { format: { type: "text" } },
		top_p: 1,
		presence_penalty: 0,
		frequency_penalty: 0,
		top_logprobs: 0,
		temperature: 1,
		reasoning: null,
		usage: null,
		max_output_tokens: null,
		max_tool_calls: null,
		store: false,
		background: false,
		service_tier: "default",
		metadata: {},
		safety_identifier: null,
		prompt_cache_key: null,
		...extra,
	};
}

function usageOf(u: { input: number; output: number; reasoning: number }): Json {
	return {
		input_tokens: u.input,
		output_tokens: u.output,
		total_tokens: u.input + u.output,
		input_tokens_details: { cached_tokens: 0 },
		output_tokens_details: { reasoning_tokens: u.reasoning },
	};
}

function resultText(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
	if (Array.isArray(content)) return content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
	return typeof result === "string" ? result : JSON.stringify(result ?? null);
}

/**
 * The Open Responses events for one Pi run, in order, each with its `sequence_number`. The last event is
 * `response.completed`, or `response.failed` when the model's last message ended in an error.
 */
export async function* openResponsesEvents(events: AsyncIterable<AgentEvent>, shell: ResponseShell): AsyncGenerator<Json, void, void> {
	let seq = 0;
	const ev = (type: string, body: Json): Json => ({ type, sequence_number: seq++, ...body });
	const output: Item[] = [];
	const usage = { input: 0, output: 0, reasoning: 0 };
	let n = 0;
	const newId = (prefix: string) => `${prefix}_${shell.id.slice(5)}_${n++}`;
	// The message item open for the assistant message streaming now, if its text has started.
	let open: { item: Item; index: number; text: string } | null = null;
	let failure: string | null = null;

	yield ev("response.created", { response: responseObject(shell, "in_progress", []) });
	yield ev("response.in_progress", { response: responseObject(shell, "in_progress", []) });

	function* openMessage(): Generator<Json> {
		const item: Item = { id: newId("msg"), type: "message", status: "in_progress", role: "assistant", content: [] };
		open = { item, index: output.length, text: "" };
		output.push(item);
		yield ev("response.output_item.added", { output_index: open.index, item: { ...item } });
		yield ev("response.content_part.added", {
			item_id: item.id,
			output_index: open.index,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		});
	}

	function* closeMessage(): Generator<Json> {
		if (!open) return;
		const { item, index, text } = open;
		const part = { type: "output_text", text, annotations: [] };
		yield ev("response.output_text.done", { item_id: item.id, output_index: index, content_index: 0, text });
		yield ev("response.content_part.done", { item_id: item.id, output_index: index, content_index: 0, part });
		Object.assign(item, { status: "completed", content: [part] });
		yield ev("response.output_item.done", { output_index: index, item: { ...item } });
		open = null;
	}

	const started = new Map<string, { name: string; args: string }>();

	for await (const e of events) {
		if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") {
			if (!open) yield* openMessage();
			const o = open as unknown as { item: Item; index: number; text: string };
			o.text += e.assistantMessageEvent.delta;
			yield ev("response.output_text.delta", {
				item_id: o.item.id,
				output_index: o.index,
				content_index: 0,
				delta: e.assistantMessageEvent.delta,
				logprobs: [],
			});
		} else if (e.type === "message_end" && (e.message as { role?: string }).role === "assistant") {
			const m = e.message as AssistantMessage;
			yield* closeMessage();
			const u = m.usage as Usage | undefined;
			if (u) {
				usage.input += u.input ?? 0;
				usage.output += u.output ?? 0;
			}
			if (m.stopReason === "error" || m.stopReason === "aborted") failure = m.errorMessage ?? m.stopReason;
		} else if (e.type === "tool_execution_start") {
			started.set(e.toolCallId, { name: e.toolName, args: JSON.stringify(e.args ?? {}) });
			if (open) yield* closeMessage();
		} else if (e.type === "tool_execution_end") {
			const call = started.get(e.toolCallId);
			const item: Item = {
				id: newId("tc"),
				type: "alpha:tool_call",
				status: e.isError ? "failed" : "completed",
				call_id: e.toolCallId,
				name: call?.name ?? e.toolName,
				arguments: call?.args ?? "{}",
				output: resultText(e.result),
			};
			const index = output.length;
			output.push(item);
			yield ev("response.output_item.added", { output_index: index, item: { ...item } });
			yield ev("response.output_item.done", { output_index: index, item: { ...item } });
		}
	}
	yield* closeMessage();

	const completedAt = Math.floor(Date.now() / 1000);
	if (failure !== null) {
		yield ev("response.failed", {
			response: responseObject(shell, "failed", output, {
				completed_at: completedAt,
				error: { code: "server_error", message: failure },
				usage: usageOf(usage),
			}),
		});
		return;
	}
	yield ev("response.completed", {
		response: responseObject(shell, "completed", output, { completed_at: completedAt, usage: usageOf(usage) }),
	});
}

/** The final response object a non-streaming request returns: the terminal event's snapshot. */
export async function finalResponse(events: AsyncGenerator<Json, void, void>): Promise<Json> {
	let last: Json | undefined;
	for await (const e of events) last = e;
	return (last?.response as Json | undefined) ?? {};
}

const ORIGIN = { api: "openai-completions", provider: "alpha", model: "client" } as const;

function partsText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
		.join("");
}

/**
 * Pi's messages for a request's `instructions` and `input`. Input is a string (one user message) or a
 * list of items: messages of any role, and earlier function calls with their outputs. Images and files
 * are dropped in this spike.
 */
export function toPiMessages(input: unknown, instructions: string | null, now = Date.now()): AgentMessage[] {
	const out: AgentMessage[] = [];
	if (instructions) out.push({ role: "system", content: instructions } as AgentMessage);
	if (typeof input === "string") {
		out.push({ role: "user", content: input, timestamp: now } as AgentMessage);
		return out;
	}
	if (!Array.isArray(input)) return out;
	const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const assistant = (content: AssistantMessage["content"]): AgentMessage =>
		({ role: "assistant", content, ...ORIGIN, usage: empty, stopReason: "stop", timestamp: now }) as unknown as AgentMessage;
	const names = new Map<string, string>();
	for (const raw of input) {
		const item = raw as Json;
		const type = item.type ?? (item.role ? "message" : undefined);
		if (type === "message") {
			const text = partsText(item.content);
			if (item.role === "assistant") out.push(assistant([{ type: "text", text }]));
			else if (item.role === "system" || item.role === "developer") out.push({ role: "system", content: text } as AgentMessage);
			else out.push({ role: "user", content: text, timestamp: now } as AgentMessage);
		} else if (type === "function_call") {
			let args: Json = {};
			try {
				args = JSON.parse(String(item.arguments ?? "{}")) as Json;
			} catch {
				args = {};
			}
			names.set(String(item.call_id), String(item.name));
			out.push(assistant([{ type: "toolCall", id: String(item.call_id), name: String(item.name), arguments: args } as ToolCall]));
		} else if (type === "function_call_output") {
			const callId = String(item.call_id);
			out.push({
				role: "toolResult",
				toolCallId: callId,
				toolName: names.get(callId) ?? "",
				content: [{ type: "text", text: partsText(item.output) }],
				isError: false,
				timestamp: now,
			} as unknown as AgentMessage);
		}
	}
	return out;
}
