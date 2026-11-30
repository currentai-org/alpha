// Turns one model request's chunk stream, as today's send layer yields it (endpointOai's `send`, with its
// lanes, failover, replay and fault injection), into the event stream Pi's agent loop reads. Pi then owns
// the turn: when to call tools, how their results go back, and when the turn ends.
//
// What Pi's events have no room for (a failover notice, a sandbox wait, search progress, the calculations
// a round made) goes to `onSide` as the chunk arrived, so the caller can pass it to the client unchanged.
// This adapter never throws: Pi's StreamFn contract wants a failure inside the stream, as an `error`
// event whose message ends on stopReason "error" or "aborted".

import { createAssistantMessageEventStream, type AssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";

type Chunk = TextGenerationStreamOutputSimplified;

/** Who answered, as Pi records it on the message. */
export type PiOrigin = Pick<AssistantMessage, "api" | "provider" | "model">;

/** The chunk fields Pi's events carry; every other field set on a chunk goes to `onSide`. */
const CARRIED = new Set(["token", "generated_text", "details", "toolCalls", "top_tokens"]);

/** A chunk's fields Pi has no event for, or undefined when it has none. */
export function sideFields(chunk: Chunk): Partial<Chunk> | undefined {
	const side: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(chunk)) if (!CARRIED.has(k) && v !== undefined) side[k] = v;
	return Object.keys(side).length ? (side as Partial<Chunk>) : undefined;
}

/** A tool call's argument text as the object Pi passes to validation; text that is not an object is `{}`,
 *  which the tool's schema then refuses the way it refuses any wrong arguments. */
function argumentsOf(text: string): ToolCall["arguments"] {
	try {
		const parsed: unknown = JSON.parse(text || "{}");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ToolCall["arguments"]) : {};
	} catch {
		return {};
	}
}

function emptyMessage(origin: PiOrigin): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		...origin,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "pending",
		timestamp: Date.now(),
	} as AssistantMessage;
}

export function chunksToPiStream(
	source: () => Promise<AsyncIterable<Chunk>>,
	origin: PiOrigin,
	onSide: (side: Partial<Chunk>) => void,
	signal?: AbortSignal
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const message = emptyMessage(origin);
	void (async () => {
		stream.push({ type: "start", partial: message });
		let textIndex: number | undefined;
		let text = "";
		const closeText = () => {
			if (textIndex === undefined) return;
			stream.push({ type: "text_end", contentIndex: textIndex, content: text, partial: message });
			textIndex = undefined;
		};
		try {
			let calls: Chunk["toolCalls"];
			let finish: string | undefined;
			for await (const chunk of await source()) {
				const side = sideFields(chunk);
				if (side) onSide(side);
				if (chunk.toolCalls?.length) calls = chunk.toolCalls;
				const reason = (chunk.details as { finish_reason?: string } | null | undefined)?.finish_reason;
				if (reason) finish = reason;
				if (chunk.token.special || !chunk.token.text) continue;
				if (textIndex === undefined) {
					message.content.push({ type: "text", text: "" });
					textIndex = message.content.length - 1;
					stream.push({ type: "text_start", contentIndex: textIndex, partial: message });
				}
				text += chunk.token.text;
				(message.content[textIndex] as { text: string }).text = text;
				stream.push({ type: "text_delta", contentIndex: textIndex, delta: chunk.token.text, partial: message });
			}
			closeText();
			for (const call of calls ?? []) {
				const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: argumentsOf(call.arguments) };
				message.content.push(toolCall);
				const contentIndex = message.content.length - 1;
				stream.push({ type: "toolcall_start", contentIndex, partial: message });
				stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
			}
			message.stopReason = calls?.length ? "toolUse" : finish === "length" ? "length" : "stop";
			stream.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message });
		} catch (e) {
			closeText();
			message.stopReason = signal?.aborted ? "aborted" : "error";
			message.errorMessage = e instanceof Error ? e.message : String(e);
			stream.push({ type: "error", reason: message.stopReason as "aborted" | "error", error: message });
		}
	})();
	return stream;
}
