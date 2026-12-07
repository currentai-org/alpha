import {
	MessageReasoningUpdateType,
	MessageUpdateType,
	PHASE_PREFIX,
	type MessageUpdate,
} from "$lib/chat/types/MessageUpdate";

// How long the model goes quiet between two of its own chunks. The route's watchdog has no deadline
// for that today: a stream that stops after its first words waits out the whole total cap. These
// numbers ride the turn's outcome line so the deadline can be set from production's real gaps.

/** A raw chunk the model wrote: answer text or streamed reasoning, visible or held. */
export function isModelChunk(update: MessageUpdate): boolean {
	return (
		update.type === MessageUpdateType.Stream ||
		(update.type === MessageUpdateType.Reasoning && update.subtype === MessageReasoningUpdateType.Stream)
	);
}

/** Updates that mean the turn is doing something other than waiting on the model: a tool or sandbox call,
 *  a search, a confirm card, a failover to another lane. */
const STEP_TYPES = new Set<MessageUpdateType>([
	MessageUpdateType.ToolProgress,
	MessageUpdateType.McpCall,
	MessageUpdateType.Mcp,
	MessageUpdateType.SearchProgress,
	MessageUpdateType.SearchAttempt,
	MessageUpdateType.WebSearch,
	MessageUpdateType.Rag,
	MessageUpdateType.AgentConfirm,
	MessageUpdateType.AgentConfirmResult,
	MessageUpdateType.AgentRun,
	MessageUpdateType.AgentStep,
	MessageUpdateType.Calculation,
	MessageUpdateType.Failover,
]);

/** A step between two chunks, so the wait across it belongs to the step. Phase markers (a search or
 *  screening starting) ride on keepalive statuses and count; the bare keepalive pulse, status
 *  changes and the turn's own error or final updates do not, so a stalled turn still reports its
 *  silence after the watchdog ends it. */
function isStep(update: MessageUpdate): boolean {
	if (STEP_TYPES.has(update.type)) return true;
	return update.type === MessageUpdateType.Status && (update.message?.startsWith(PHASE_PREFIX) ?? false);
}

/**
 * Tracks the longest wait between two model chunks. A step in between (isStep) ends the count, so the
 * gap across it is not counted.
 */
export class ModelGapTracker {
	private lastAt: number | undefined;
	private stepSinceLast = false;
	/** The longest counted gap so far, 0 before a second chunk. */
	maxGapMs = 0;

	observe(update: MessageUpdate, now: number): void {
		if (isModelChunk(update)) {
			if (this.lastAt !== undefined && !this.stepSinceLast) {
				this.maxGapMs = Math.max(this.maxGapMs, now - this.lastAt);
			}
			this.lastAt = now;
			this.stepSinceLast = false;
		} else if (isStep(update)) {
			this.stepSinceLast = true;
		}
	}

	/** How long the model has been quiet since its last chunk. Null before its first chunk, or when a
	 *  step has run since, since that wait belongs to the step. */
	silentMs(now: number): number | null {
		return this.lastAt === undefined || this.stepSinceLast ? null : now - this.lastAt;
	}
}
