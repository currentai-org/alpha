import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { finalResponse, openResponsesEvents, toPiMessages } from "./fromPiEvents";

const shell = { id: "resp_abc", model: "m", instructions: null, createdAt: 1 };
const usage = { input: 10, output: 5 };

function assistant(content: unknown[], stopReason = "stop") {
	return { role: "assistant", content, usage, stopReason } as never;
}

async function* run(events: AgentEvent[]) {
	for (const e of events) yield e;
}

/** A turn where Pi streams a sentence, runs calculate on the server, then answers. */
const toolTurn: AgentEvent[] = [
	{ type: "agent_start" },
	{ type: "message_update", message: assistant([]), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Let me ", partial: assistant([]) } as never },
	{ type: "message_update", message: assistant([]), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "work it out.", partial: assistant([]) } as never },
	{ type: "message_end", message: assistant([{ type: "text", text: "Let me work it out." }, { type: "toolCall", id: "c1", name: "calculate", arguments: { expression: "6*7" } }], "toolUse") },
	{ type: "tool_execution_start", toolCallId: "c1", toolName: "calculate", args: { expression: "6*7" } },
	{ type: "tool_execution_end", toolCallId: "c1", toolName: "calculate", result: { content: [{ type: "text", text: '{"result":"42"}' }] }, isError: false },
	{ type: "message_update", message: assistant([]), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "It is 42.", partial: assistant([]) } as never },
	{ type: "message_end", message: assistant([{ type: "text", text: "It is 42." }]) },
	{ type: "agent_end", messages: [] },
];

describe("openResponsesEvents", () => {
	it("frames a Pi run in the spec's lifecycle: created first, a terminal event last, sequence numbers in order", async () => {
		const out = [];
		for await (const e of openResponsesEvents(run(toolTurn), shell)) out.push(e);
		expect(out[0].type).toBe("response.created");
		expect(out[1].type).toBe("response.in_progress");
		expect(out.at(-1)?.type).toBe("response.completed");
		expect(out.map((e) => e.sequence_number)).toEqual(out.map((_, i) => i));
	});

	it("streams text deltas inside an added and done message item", async () => {
		const types = [];
		for await (const e of openResponsesEvents(run(toolTurn), shell)) types.push(e.type);
		expect(types.slice(2, 9)).toEqual([
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_text.delta",
			"response.output_text.done",
			"response.content_part.done",
			"response.output_item.done",
		]);
	});

	it("reports a server-run tool as one alpha:tool_call item with its result, never as a function_call the client must run", async () => {
		const res = await finalResponse(openResponsesEvents(run(toolTurn), shell));
		const output = res.output as { type: string; [k: string]: unknown }[];
		expect(output.map((i) => i.type)).toEqual(["message", "alpha:tool_call", "message"]);
		expect(output[1]).toMatchObject({ name: "calculate", arguments: '{"expression":"6*7"}', output: '{"result":"42"}', status: "completed" });
		expect(output.some((i) => i.type === "function_call")).toBe(false);
		expect(res.usage).toMatchObject({ input_tokens: 20, output_tokens: 10, total_tokens: 30 });
	});

	it("ends in response.failed when the model's last message errored", async () => {
		const failed: AgentEvent[] = [{ type: "message_end", message: { ...(assistant([], "error") as object), errorMessage: "upstream 500" } as never }];
		const res = await finalResponse(openResponsesEvents(run(failed), shell));
		expect(res).toMatchObject({ status: "failed", error: { message: "upstream 500" } });
	});
});

describe("toPiMessages", () => {
	it("turns a string input into one user message after the instructions", () => {
		expect(toPiMessages("hi", "be brief", 5)).toEqual([
			{ role: "system", content: "be brief" },
			{ role: "user", content: "hi", timestamp: 5 },
		]);
	});

	it("carries an earlier client function call and its output into Pi's tool round", () => {
		const msgs = toPiMessages(
			[
				{ type: "message", role: "user", content: [{ type: "input_text", text: "weather?" }] },
				{ type: "function_call", call_id: "x", name: "get_weather", arguments: '{"city":"Paris"}' },
				{ type: "function_call_output", call_id: "x", output: "sunny" },
			],
			null,
			5
		) as { role: string; content: unknown; toolName?: string }[];
		expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(msgs[2]).toMatchObject({ toolName: "get_weather", content: [{ type: "text", text: "sunny" }] });
	});
});
