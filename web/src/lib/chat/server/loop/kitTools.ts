// A NativeToolKit as Pi's agent loop takes it: one AgentTool per definition, plus the hook that runs the
// kit's `beforeRun` (an MCP write's confirmation card) on each call before it executes.
//
// The arguments a call runs with are the object Pi validated and passed to `beforeToolCall`; the same
// object then reaches `execute` (agent-loop.ts, `prepared`). Both sides serialize it with `argumentText`,
// so the text a confirmation card was bound to is the text `kit.run` checks it against.

import type { AgentMessage, AgentTool, AgentToolResult, BeforeToolCallContext, BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { NativeToolKit, NativeToolResult, PausedRounds, StreamedToolCall, TextGenerationStreamOutputSimplified } from "$lib/chat/server/endpoints/types";

/** The tool result a parked call leaves on the turn it ended. Nothing reads it back to the model. */
const PARKED_REASON = "not run yet: waiting for the person's answer to the confirmation card.";

/** What a kit's `beforeRun` shows while it waits on the person. */
export type BeforeRunFrame = Pick<TextGenerationStreamOutputSimplified, "agentConfirm" | "agentConfirmResult">;

/** One call's arguments as the kit reads them: the JSON text of the object Pi validated. */
export function argumentText(args: unknown): string {
	return JSON.stringify(args ?? {});
}

/** Arguments with the properties a schema forbids taken out, so a call that adds one (a URL to a tool
 *  that only ever opens the person's own link) reaches the tool, which decides what to do, instead of
 *  failing validation. Whatever else is wrong still fails it. */
export function withoutUndeclared(parameters: object, args: unknown): unknown {
	const schema = parameters as { additionalProperties?: unknown; properties?: Record<string, unknown> };
	if (schema.additionalProperties !== false || !args || typeof args !== "object" || Array.isArray(args)) return args;
	const declared = new Set(Object.keys(schema.properties ?? {}));
	return Object.fromEntries(Object.entries(args).filter(([k]) => declared.has(k)));
}

function asStreamedCall(id: string, name: string, args: unknown): StreamedToolCall {
	return { id, name, arguments: argumentText(args) };
}

/** How the turn steers each call's run. `answered` returns the result a call is given without running
 *  (one a parked round already ran, or a refusal once a card has parked the turn), or undefined to run
 *  it; `ran` hears each result the kit returned, so a card that parks can save what its round already ran. */
export type ToolRunHooks = {
	answered?: (callId: string) => string | undefined;
	ran?: (callId: string, content: string) => void;
};

/** The kit's tools for Pi. Each result keeps the kit's whole `NativeToolResult` in `details`, so the
 *  turn can pass its sources, calculations and MCP trace to the client. `kit.run` never throws, so
 *  neither does `execute`. */
export function kitTools(kit: NativeToolKit, hooks: ToolRunHooks = {}): AgentTool<object, NativeToolResult>[] {
	const alone = new Set(kit.sequentialTools ?? []);
	return kit.definitions.map(({ function: f }) => ({
		name: f.name,
		label: f.name,
		description: f.description,
		parameters: f.parameters,
		executionMode: alone.has(f.name) ? ("sequential" as const) : ("parallel" as const),
		prepareArguments: (args: unknown) => withoutUndeclared(f.parameters, args) as never,
		async execute(toolCallId, params): Promise<AgentToolResult<NativeToolResult>> {
			const given = hooks.answered?.(toolCallId);
			if (given !== undefined) return { content: [{ type: "text", text: given }], details: { content: given } };
			const result = await kit.run(asStreamedCall(toolCallId, f.name, params));
			hooks.ran?.(toolCallId, result.content);
			return { content: [{ type: "text", text: result.content }], details: result };
		},
	}));
}

/** Pi's `beforeToolCall` for this kit: runs `kit.beforeRun` on the one call and hands each frame it
 *  yields to `emit` as it happens. It never blocks the call itself: a person's "no" reaches `kit.run`,
 *  which answers the model with why nothing ran. Absent when the kit has no `beforeRun`. */
export function kitBeforeToolCall(
	kit: NativeToolKit,
	emit: (frame: BeforeRunFrame) => void,
	pausedAt?: (sofar: readonly AgentMessage[], round: AssistantMessage, cardCallId: string) => PausedRounds
): ((ctx: BeforeToolCallContext) => Promise<BeforeToolCallResult | undefined>) | undefined {
	const beforeRun = kit.beforeRun?.bind(kit);
	if (!beforeRun) return undefined;
	return async ({ toolCall, args, context, assistantMessage }) => {
		const paused = pausedAt ? () => pausedAt(context.messages, assistantMessage, toolCall.id) : undefined;
		for await (const frame of beforeRun([asStreamedCall(toolCall.id, toolCall.name, args)], paused)) emit(frame);
		// A parked card: the turn ends here, its card saved open, and the task's next run makes the call.
		if (kit.endsTurn?.(toolCall.id)) return { block: true, terminate: true, reason: PARKED_REASON };
		return undefined;
	};
}
