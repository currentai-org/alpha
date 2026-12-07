import { describe, expect, it } from "vitest";
import { NoFirstChunkError } from "$lib/chat/server/endpoints/failover";
import { MessageUpdateType, type MessageUpdate } from "$lib/chat/types/MessageUpdate";
import { upstreamSilentMessage, watchdogBlamesModel, watchdogCountsTowardBusy, watchdogTimedOutMessage } from "./upstreamSilent";

describe("upstreamSilentMessage", () => {
	it("gives a last lane that never sent a first chunk the took-too-long sentence, naming the model", () => {
		expect(
			upstreamSilentMessage(new NoFirstChunkError("no first chunk within 20000ms"), "Apertus 1.5 70B")
		).toBe("Apertus 1.5 70B took too long to respond. Please try again.");
	});

	it("returns null for any other error, so the busy, dropped and failed mappers still decide those", () => {
		expect(upstreamSilentMessage(Object.assign(new Error("429"), { status: 429 }), "Apertus 1.5 70B")).toBeNull();
		expect(upstreamSilentMessage(new Error("no first chunk"), "Apertus 1.5 70B")).toBeNull();
	});
});

describe("watchdogTimedOutMessage", () => {
	const search = { type: MessageUpdateType.WebSearch } as unknown as MessageUpdate;
	const token = { type: MessageUpdateType.Stream, token: "Hi" } as MessageUpdate;
	const generic = "The request took too long to respond. Please try again.";
	const named = "Apertus 1.5 70B took too long to respond. Please try again.";

	it("does not name the model when one of our tool steps ran after the model call began", () => {
		expect(watchdogTimedOutMessage([token, search], 0, "Apertus 1.5 70B")).toBe(generic);
	});

	it("does not name the model when the stall came before retrieval finished", () => {
		expect(watchdogTimedOutMessage([], undefined, "Apertus 1.5 70B")).toBe(generic);
	});

	it("names the model when it went quiet after retrieval, even if a search was stamped before the call", () => {
		expect(watchdogTimedOutMessage([search], 1, "Apertus 1.5 70B")).toBe(named);
		expect(watchdogTimedOutMessage([search, token], 1, "Apertus 1.5 70B")).toBe(named);
	});
});

describe("watchdogBlamesModel with the route's stream state: whose stall the turn outcome logs", () => {
	const token = { type: MessageUpdateType.Stream, token: "Hi" } as MessageUpdate;
	const sources = { type: MessageUpdateType.Rag, sources: [] } as unknown as MessageUpdate;
	const toolStarted = { type: MessageUpdateType.ToolProgress, n: 1, tool: "run_code" } as unknown as MessageUpdate;
	const toolEnded = { type: MessageUpdateType.ToolProgress, n: 1, tool: "run_code", ms: 900 } as unknown as MessageUpdate;
	const agentRun = { type: MessageUpdateType.AgentRun } as unknown as MessageUpdate;
	const idle = { runningTools: false, toolCallPending: false, waitingForSandbox: false };

	it("blames the model when round 1 searched and finished, and round 2's model stream then went quiet", () => {
		expect(watchdogBlamesModel([token, sources], 0, idle)).toBe(true);
		expect(watchdogBlamesModel([token, toolEnded], 0, idle)).toBe(true);
	});

	it("blames our step while a search is retrieving, a tool call is pending or a sandbox is awaited", () => {
		expect(watchdogBlamesModel([token, sources], 0, { ...idle, runningTools: true })).toBe(false);
		expect(watchdogBlamesModel([token, toolStarted], 0, { ...idle, toolCallPending: true })).toBe(false);
		expect(watchdogBlamesModel([token], 0, { ...idle, waitingForSandbox: true })).toBe(false);
	});

	it("blames our step when a step with no finished record is the last thing that happened", () => {
		expect(watchdogBlamesModel([token, agentRun], 0, idle)).toBe(false);
	});

	it("blames the model when it streamed after a step with no finished record", () => {
		expect(watchdogBlamesModel([agentRun, token], 0, idle)).toBe(true);
	});

	it("blames the model when no step of ours ran after the call began", () => {
		expect(watchdogBlamesModel([token], 0, idle)).toBe(true);
	});

	it("blames neither the model nor anything new when retrieval never finished", () => {
		expect(watchdogBlamesModel([], undefined, idle)).toBe(false);
	});
});

describe("watchdogCountsTowardBusy", () => {
	const search = { type: MessageUpdateType.WebSearch } as unknown as MessageUpdate;
	const silentTurn = {
		updates: [search],
		generationUpdatesFrom: 1,
		firstTokenAt: undefined,
		faultInjected: false,
		isLocalModel: false,
	};

	it("counts a watchdog-ended turn whose model sent no token after its call began, so SEA-LION and ALIA outages reach the busy mark", () => {
		expect(watchdogCountsTowardBusy(silentTurn)).toBe(true);
	});

	it("does not count a model that had started answering, since a slow answer is not a busy model", () => {
		expect(watchdogCountsTowardBusy({ ...silentTurn, firstTokenAt: new Date() })).toBe(false);
	});

	it("does not count a stall in our own tool step or in retrieval, which is not the model's", () => {
		expect(watchdogCountsTowardBusy({ ...silentTurn, updates: [search], generationUpdatesFrom: 0 })).toBe(false);
		expect(watchdogCountsTowardBusy({ ...silentTurn, generationUpdatesFrom: undefined })).toBe(false);
	});

	it("never counts a turn with an injected fault, since the mark is shared by everyone on the deployment", () => {
		expect(watchdogCountsTowardBusy({ ...silentTurn, faultInjected: true })).toBe(false);
	});

	it("never counts a visitor's local model, which Auto does not route to", () => {
		expect(watchdogCountsTowardBusy({ ...silentTurn, isLocalModel: true })).toBe(false);
	});
});

describe("the e2e grade's reading of these sentences", () => {
	it("counts the named sentence as a model that never answered", async () => {
		const { namesASilentModel } = await import("../../../../../e2e/scenarios/helpers/upstreamAdvisory");
		const named = upstreamSilentMessage(new NoFirstChunkError("no first chunk"), "Apertus 1.5 70B");
		expect(namesASilentModel(`Alpha\n${named}\nRetry`)).toBe(true);
	});

	it("never counts the generic sentence, which means our own step stalled", async () => {
		const { namesASilentModel } = await import("../../../../../e2e/scenarios/helpers/upstreamAdvisory");
		const search = { type: MessageUpdateType.WebSearch } as unknown as MessageUpdate;
		expect(namesASilentModel(watchdogTimedOutMessage([search], 0, "Apertus 1.5 70B"))).toBe(false);
	});
});
