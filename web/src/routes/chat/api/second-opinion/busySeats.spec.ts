import { beforeEach, describe, it, expect, vi } from "vitest";
import type { Message } from "$lib/chat/types/Message";

// The panel skips a seat the busy breaker marks, and answers from the rest; with every seat busy it
// says the second opinion is unavailable and calls no model.

vi.mock("$lib/chat/server/api/utils/requireAuth", () => ({ requireAuth: vi.fn() }));
vi.mock("$lib/chat/server/chat/rateLimit", () => ({ enforceRequestRateLimits: vi.fn(async () => {}) }));
const APERTUS = "swiss-ai/apertus-v1.5-70b";
const BIELIK = "speakleash/Bielik-11B-v3.0-Instruct";
vi.mock("$lib/chat/server/models", () => ({
	models: [
		{ id: "swiss-ai/apertus-v1.5-70b", displayName: "Apertus" },
		{ id: "speakleash/Bielik-11B-v3.0-Instruct", displayName: "Bielik" },
		{ id: "aggregator", displayName: "Aggregator" },
	],
}));
vi.mock("$lib/chat/server/config", () => ({
	config: { COMPARE_PANEL: "swiss-ai/apertus-v1.5-70b,speakleash/Bielik-11B-v3.0-Instruct", AGGREGATOR_MODEL: "aggregator" },
}));
vi.mock("$lib/chat/server/tuning", () => ({ getTuning: vi.fn(async () => ({})) }));
vi.mock("$lib/chat/server/chat/conversationWrites", () => ({
	saveConversationMessages: vi.fn(async () => {}),
	snapshotConversation: vi.fn(() => ({})),
}));
const busy = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("$lib/chat/server/modelBusy", () => ({ busyModels: vi.fn(async () => busy.ids) }));

const CONVERSATION_ID = "6ac791cf57521cfe0678163b";
vi.mock("$lib/chat/server/api/utils/resolveConversation", () => ({
	resolveConversation: vi.fn(async () => ({
		_id: CONVERSATION_ID,
		rootMessageId: "s",
		userId: "u-1",
		messages: [
			{ id: "s", from: "system", content: "", ancestors: [], children: ["u1"] },
			{ id: "u1", from: "user", content: "What is the capital of Australia?", ancestors: ["s"], children: ["a1"] },
			{ id: "a1", from: "assistant", content: "Canberra.", ancestors: ["s", "u1"], children: [] },
		] as unknown as Message[],
	})),
}));

const called: string[] = [];
vi.mock("$lib/chat/server/generateFromDefaultEndpoint", () => ({
	generateFromDefaultEndpoint: (opts: { modelId: string }) => {
		called.push(opts.modelId);
		return (async function* () {
			yield* [];
			return opts.modelId === "aggregator" ? "AGREES" : "Canberra is right.";
		})();
	},
}));

type Event = { type?: string; available?: boolean; reason?: string; panelists?: { model: string }[]; opinions?: { model: string }[] };

async function askPanel(): Promise<Event[]> {
	const { POST } = await import("./+server");
	const response = await POST({
		locals: { sessionId: "sess-1" } as App.Locals,
		request: new Request("http://localhost/chat/api/second-opinion", {
			method: "POST",
			body: JSON.stringify({ conversationId: CONVERSATION_ID, messageId: "a1" }),
		}),
		getClientAddress: () => "203.0.113.7",
	} as Parameters<typeof POST>[0]);
	const text = await response.text();
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Event);
}

describe("POST /chat/api/second-opinion — busy panel seats", () => {
	beforeEach(() => {
		called.length = 0;
		busy.ids = [];
	});

	it("leaves out a seat the busy breaker marks and answers from the other seats", async () => {
		busy.ids = [BIELIK];
		const events = await askPanel();
		expect(called).not.toContain(BIELIK);
		expect(called).toContain(APERTUS);
		expect(events.find((e) => e.type === "panel")?.panelists?.map((p) => p.model)).toEqual([APERTUS]);
		const done = events.find((e) => e.type === "done");
		expect(done?.available).toBe(true);
		expect(done?.opinions?.map((o) => o.model)).toEqual([APERTUS]);
	});

	it("asks every seat when none is busy", async () => {
		const events = await askPanel();
		expect(called).toEqual(expect.arrayContaining([APERTUS, BIELIK]));
		expect(events.find((e) => e.type === "panel")?.panelists).toHaveLength(2);
	});

	it("says the second opinion is unavailable, calling no model, when every seat is busy", async () => {
		busy.ids = [APERTUS, BIELIK];
		const events = await askPanel();
		expect(called).toEqual([]);
		expect(events).toEqual([{ available: false, reason: "busy" }]);
	});
});
