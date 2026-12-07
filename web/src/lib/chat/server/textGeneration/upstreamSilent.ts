import { NoFirstChunkError } from "$lib/chat/server/endpoints/failover";
import { MessageReasoningUpdateType, MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";

// A picked model's last lane that sends nothing gives up at its deadline (failover.ts) instead
// of waiting out the route's 45s watchdog. The visitor sees the same sentence the watchdog would have
// shown, sooner, and the error's 504 carries through as the status.
// The sentence names the model, as the busy notice does (upstreamBusy.ts), so a person who
// picked a model is told which one didn't answer.

/** The visitor-facing sentence for a turn that ran out of time before `modelName` answered. */
function timedOutMessage(modelName: string): string {
	return `${modelName} took too long to respond. Please try again.`;
}

/** The visitor-facing message for a generation error, or null when no lane ever sent a first chunk. */
export function upstreamSilentMessage(err: unknown, modelName: string): string | null {
	if (!(err instanceof NoFirstChunkError)) return null;
	return timedOutMessage(modelName);
}

// The generation watchdog also fires when our own step stalls (a web search, an agent or MCP
// tool, retrieval), and naming the model would then blame it for our wait. Those turns get the plain
// sentence.
const TOOL_STEP_TYPES: ReadonlySet<MessageUpdateType> = new Set([
	MessageUpdateType.AgentStep,
	MessageUpdateType.AgentRun,
	MessageUpdateType.AgentTools,
	MessageUpdateType.WebSearch,
	MessageUpdateType.SearchAttempt,
	MessageUpdateType.SearchProgress,
	MessageUpdateType.ToolProgress,
	MessageUpdateType.Mcp,
	MessageUpdateType.McpCall,
	MessageUpdateType.Rag,
]);

/** The generic sentence, for a timeout that is not the model's alone. */
const GENERIC_TIMED_OUT_MESSAGE = "The request took too long to respond. Please try again.";

/**
 * The visitor-facing sentence when the generation watchdog fires. `generationUpdatesFrom` is how many
 * updates the turn held when the model call began, or undefined if retrieval never finished; only
 * updates after it count, since a search stamped before the call says nothing about who stalled.
 */
export function watchdogTimedOutMessage(
	updates: readonly MessageUpdate[] | undefined,
	generationUpdatesFrom: number | undefined,
	modelName: string
): string {
	return watchdogBlamesModel(updates, generationUpdatesFrom)
		? timedOutMessage(modelName)
		: GENERIC_TIMED_OUT_MESSAGE;
}

/** What the route's stream state says is running when the watchdog fires (streamUpdate.ts). */
export interface StepsInFlight {
	/** A native tool round is retrieving (a `searching*` phase marker, not yet followed by text). */
	runningTools: boolean;
	/** A sandbox or MCP call started and the model has not streamed since. */
	toolCallPending: boolean;
	/** A code call is waiting for a free sandbox. */
	waitingForSandbox: boolean;
}

// Updates that record a step of ours as finished: a search's results, a search that found nothing or
// failed, an MCP call's outcome. A ToolProgress counts once it carries its duration (`ms`).
const FINISHED_STEP_TYPES: ReadonlySet<MessageUpdateType> = new Set([
	MessageUpdateType.WebSearch,
	MessageUpdateType.SearchAttempt,
	MessageUpdateType.Rag,
	MessageUpdateType.McpCall,
]);

function stepFinished(u: MessageUpdate): boolean {
	if (FINISHED_STEP_TYPES.has(u.type)) return true;
	return u.type === MessageUpdateType.ToolProgress && typeof (u as { ms?: unknown }).ms === "number";
}

function modelStreamed(u: MessageUpdate): boolean {
	return (
		(u.type === MessageUpdateType.Stream && !!(u as { token?: string }).token) ||
		(u.type === MessageUpdateType.Reasoning && (u as { subtype?: unknown }).subtype === MessageReasoningUpdateType.Stream)
	);
}

/**
 * Whether a watchdog stall is the model's own: the model call had begun and none of our steps was
 * running when the watchdog fired. Without `inFlight` any tool step after the call began counts as
 * ours. With it, a step that finished before the model went quiet is not ours: a native turn that
 * searched in round 1 and then stalled in round 2's model stream is the model's.
 */
export function watchdogBlamesModel(
	updates: readonly MessageUpdate[] | undefined,
	generationUpdatesFrom: number | undefined,
	inFlight?: StepsInFlight
): boolean {
	if (generationUpdatesFrom === undefined) return false;
	// A step the stream state says is running is ours, whether or not it has stamped anything yet.
	if (inFlight && (inFlight.runningTools || inFlight.toolCallPending || inFlight.waitingForSandbox)) return false;
	const since = (updates ?? []).slice(generationUpdatesFrom);
	const lastStep = since.findLastIndex((u) => TOOL_STEP_TYPES.has(u.type));
	if (lastStep === -1) return true;
	if (!inFlight) return false;
	// No step is running. The last step either finished, or the model streamed after it.
	return stepFinished(since[lastStep]) || since.slice(lastStep + 1).some(modelStreamed);
}

/**
 * Whether a turn the generation watchdog ended counts toward the model's busy mark
 * (modelBusy.ts). A model with no last-lane give-up (harnessProfiles.ts `silentGiveUpMs`), such as SEA-LION and
 * ALIA, signals failure only this way, and failover.ts cannot tell this abort from a
 * visitor's Stop, so the route decides it. It counts only when the model sent no token at all (a slow
 * answer still writing is not busy), the stall was the model's (the tool-step rule above), no fault was
 * injected (the mark is shared by everyone on the deployment), and the model is a served gateway model.
 */
export function watchdogCountsTowardBusy(turn: {
	updates: readonly MessageUpdate[] | undefined;
	generationUpdatesFrom: number | undefined;
	firstTokenAt: Date | undefined;
	faultInjected: boolean;
	isLocalModel: boolean;
}): boolean {
	return (
		turn.firstTokenAt === undefined &&
		!turn.faultInjected &&
		!turn.isLocalModel &&
		watchdogBlamesModel(turn.updates, turn.generationUpdatesFrom)
	);
}
