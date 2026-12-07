// The outcome line's model-silence numbers: the longest wait between two model chunks counts only the
// model's own silence (a tool step between chunks resets it, keepalives do not), and a turn that ends
// on a stalled stream reports how long the model had been quiet.
import { describe, expect, it } from "vitest";
import {
	MessageReasoningUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "$lib/chat/types/MessageUpdate";
import { ModelGapTracker } from "./modelGap";

const token = (t: string) => ({ type: MessageUpdateType.Stream, token: t }) as MessageUpdate;
const thinking = { type: MessageUpdateType.Reasoning, subtype: MessageReasoningUpdateType.Stream, token: "…" } as MessageUpdate;
const keepAlive = { type: MessageUpdateType.Status, status: MessageUpdateStatus.KeepAlive } as MessageUpdate;
const toolStep = { type: MessageUpdateType.ToolProgress } as MessageUpdate;
const searchPhase = { type: MessageUpdateType.Status, status: MessageUpdateStatus.KeepAlive, message: "phase:searching" } as MessageUpdate;
const turnError = { type: MessageUpdateType.Status, status: MessageUpdateStatus.Error, message: "timed out" } as MessageUpdate;

function feed(events: [MessageUpdate, number][]) {
	const t = new ModelGapTracker();
	for (const [u, at] of events) t.observe(u, at);
	return t;
}

describe("the model-silence numbers on a turn's outcome line", () => {
	it("a stream that stops after its first words reports the silence since its last chunk", () => {
		const t = feed([
			[token("The"), 1_000],
			[token(" answer"), 1_200],
			[keepAlive, 5_000],
			[keepAlive, 30_000],
		]);
		expect(t.maxGapMs).toBe(200);
		expect(t.silentMs(38_200), "keepalives are ours and prove nothing about the model").toBe(37_000);
	});

	it("the longest gap counts reasoning chunks as the model's output", () => {
		const t = feed([
			[thinking, 0],
			[thinking, 4_000],
			[token("Yes"), 4_500],
		]);
		expect(t.maxGapMs).toBe(4_000);
	});

	it("a tool step between two chunks is not counted as the model's silence", () => {
		const t = feed([
			[token("Let me look"), 0],
			[toolStep, 100],
			[token("Found it"), 60_000],
			[token("."), 60_300],
		]);
		expect(t.maxGapMs).toBe(300);
	});

	it("an error the turn yields after the watchdog ends a stalled stream keeps the model's silence", () => {
		const t = feed([
			[token("The"), 1_000],
			[turnError, 46_000],
		]);
		expect(t.silentMs(46_100)).toBe(45_100);
	});

	it("a search phase marker on a keepalive is a step", () => {
		const t = feed([
			[token("Let me search"), 0],
			[searchPhase, 50],
			[token("Found"), 20_000],
		]);
		expect(t.maxGapMs).toBe(0);
	});

	it("reports no silence before the first chunk, or while a step runs", () => {
		expect(new ModelGapTracker().silentMs(10_000)).toBeNull();
		const t = feed([
			[token("Searching"), 0],
			[toolStep, 50],
		]);
		expect(t.silentMs(40_000)).toBeNull();
	});
});
