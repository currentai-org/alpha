import {
	MessageReasoningUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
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

/** Our own keepalive pulse, which says nothing about the model. */
function isKeepAlive(update: MessageUpdate): boolean {
	return update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive;
}

/**
 * Tracks the longest wait between two model chunks. Anything else the turn yields in between (a search,
 * a tool call, a confirm card, a failover) is a step that is not the model's silence, so the gap across
 * it is not counted. Keepalives are ignored.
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
		} else if (!isKeepAlive(update)) {
			this.stepSinceLast = true;
		}
	}

	/** How long the model has been quiet since its last chunk. Null before its first chunk, or when a
	 *  step has run since, since that wait belongs to the step. */
	silentMs(now: number): number | null {
		return this.lastAt === undefined || this.stepSinceLast ? null : now - this.lastAt;
	}
}
