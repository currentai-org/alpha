// A NativeToolKit as Pi's agent loop takes it: one AgentTool per definition, plus the hook that runs the
// kit's `beforeRun` (an MCP write's confirmation card) on each call before it executes.
//
// The arguments a call runs with are the object Pi validated and passed to `beforeToolCall`; the same
// object then reaches `execute` (agent-loop.ts, `prepared`). Both sides serialize it with `argumentText`,
// so the text a confirmation card was bound to is the text `kit.run` checks it against.

import type { AgentTool, AgentToolResult, BeforeToolCallContext, BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import type { NativeToolKit, NativeToolResult, StreamedToolCall, TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";

/** What a kit's `beforeRun` shows while it waits on the person. */
export type BeforeRunFrame = Pick<TextGenerationStreamOutputSimplified, "agentConfirm" | "agentConfirmResult">;

/** One call's arguments as the kit reads them: the JSON text of the object Pi validated. */
export function argumentText(args: unknown): string {
	return JSON.stringify(args ?? {});
}

function asStreamedCall(id: string, name: string, args: unknown): StreamedToolCall {
	return { id, name, arguments: argumentText(args) };
}

/** The kit's tools for Pi. Each result keeps the kit's whole `NativeToolResult` in `details`, so the
 *  turn can pass its sources, calculations and MCP trace to the client. `kit.run` never throws, so
 *  neither does `execute`. */
export function kitTools(kit: NativeToolKit): AgentTool<object, NativeToolResult>[] {
	const executionMode = kit.sequential ? "sequential" : "parallel";
	return kit.definitions.map(({ function: f }) => ({
		name: f.name,
		label: f.name,
		description: f.description,
		parameters: f.parameters,
		executionMode,
		async execute(toolCallId, params): Promise<AgentToolResult<NativeToolResult>> {
			const result = await kit.run(asStreamedCall(toolCallId, f.name, params));
			return { content: [{ type: "text", text: result.content }], details: result };
		},
	}));
}

/** Pi's `beforeToolCall` for this kit: runs `kit.beforeRun` on the one call and hands each frame it
 *  yields to `emit` as it happens. It never blocks the call itself: a person's "no" reaches `kit.run`,
 *  which answers the model with why nothing ran. Absent when the kit has no `beforeRun`. */
export function kitBeforeToolCall(
	kit: NativeToolKit,
	emit: (frame: BeforeRunFrame) => void
): ((ctx: BeforeToolCallContext) => Promise<BeforeToolCallResult | undefined>) | undefined {
	const beforeRun = kit.beforeRun?.bind(kit);
	if (!beforeRun) return undefined;
	return async ({ toolCall, args }) => {
		for await (const frame of beforeRun([asStreamedCall(toolCall.id, toolCall.name, args)])) emit(frame);
		return undefined;
	};
}
