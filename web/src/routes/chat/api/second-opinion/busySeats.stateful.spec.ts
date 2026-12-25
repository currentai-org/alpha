/**
 * The second-opinion panel skips a seat the busy breaker marks, and answers from the rest; with every
 * seat busy it says the second opinion is unavailable and calls no model. Run against the real
 * `alert_state` table: the mark is written by noteFailed under a scope of this file's own, and the
 * route reads it through the request's `x-e2e-busy-scope` behind the fault-inject gate, so nothing
 * here reaches another test's reads or a visitor's.
 */
import { randomUUID } from "node:crypto";
import { like } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "$lib/chat/types/Message";
import { getDb } from "$lib/chat/server/db/client";
import { alertState } from "$lib/chat/server/db/schema";
import { noteFailed } from "$lib/chat/server/modelBusy";

vi.mock("$lib/chat/server/api/utils/requireAuth", () => ({ requireAuth: vi.fn() }));
vi.mock("$lib/chat/server/chat/rateLimit", () => ({ enforceRequestRateLimits: vi.fn(async () => {}) }));
const APERTUS = "swiss-ai/apertus-v1.5-70b";
const BIELIK = "speakleash/Bielik-11B-v3.2-Instruct";
const TOKEN = "busy-seats-spec-token";
vi.mock("$lib/chat/server/models", () => ({
	models: [
		{ id: "swiss-ai/apertus-v1.5-70b", displayName: "Apertus" },
		{ id: "speakleash/Bielik-11B-v3.2-Instruct", displayName: "Bielik" },
		{ id: "aggregator", displayName: "Aggregator" },
	],
}));
vi.mock("$lib/chat/server/config", () => ({
	config: {
		COMPARE_PANEL: "swiss-ai/apertus-v1.5-70b,speakleash/Bielik-11B-v3.2-Instruct",
		AGGREGATOR_MODEL: "aggregator",
		E2E_FAULT_INJECT_TOKEN: "busy-seats-spec-token",
	},
}));
vi.mock("$lib/chat/server/tuning", () => ({ getTuning: vi.fn(async () => ({})) }));
// multimodalEnabled reads a PostHog flag; under the preview label the gate needs, that read never settles here.
vi.mock("$lib/chat/server/textOnly", () => ({ multimodalEnabled: () => false }));
vi.mock("$lib/chat/server/chat/conversationWrites", () => ({
	saveConversationMessages: vi.fn(async () => {}),
	snapshotConversation: vi.fn(() => ({})),
}));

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

const scopes: string[] = [];
const freshScope = () => {
	const scope = `panelbusy-${randomUUID().slice(0, 8)}`;
	scopes.push(scope);
	return scope;
};
afterAll(async () => {
	for (const scope of scopes) await getDb().delete(alertState).where(like(alertState.key, `busy@${scope}:%`));
});

/** Asks the panel. `scope` is sent as `x-e2e-busy-scope`, with the gate's token unless `token` is false. */
async function askPanel(scope: string, { token = true } = {}): Promise<Event[]> {
	const { POST } = await import("./+server");
	const headers = new Headers({ "x-e2e-busy-scope": scope });
	if (token) headers.set("x-e2e-fault-inject-token", TOKEN);
	const response = await POST({
		locals: { sessionId: "sess-1" } as App.Locals,
		request: new Request("http://localhost/chat/api/second-opinion", {
			method: "POST",
			headers,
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
		process.env.VERCEL_ENV = "preview";
	});
	afterEach(() => {
		delete process.env.VERCEL_ENV;
	});

	it("leaves out a seat marked busy under the request's scope and answers from the other seats", async () => {
		const scope = freshScope();
		await noteFailed(BIELIK, scope, { decisive: true });
		const events = await askPanel(scope);
		expect(called).not.toContain(BIELIK);
		expect(called).toContain(APERTUS);
		expect(events.find((e) => e.type === "panel")?.panelists?.map((p) => p.model)).toEqual([APERTUS]);
		const done = events.find((e) => e.type === "done");
		expect(done?.available).toBe(true);
		expect(done?.opinions?.map((o) => o.model)).toEqual([APERTUS]);
	});

	it("asks every seat when nothing is marked under the request's scope", async () => {
		const events = await askPanel(freshScope());
		expect(called).toEqual(expect.arrayContaining([APERTUS, BIELIK]));
		expect(events.find((e) => e.type === "panel")?.panelists).toHaveLength(2);
	});

	it("ignores a scoped mark when the request does not pass the fault-inject gate", async () => {
		const scope = freshScope();
		await noteFailed(BIELIK, scope, { decisive: true });
		await askPanel(scope, { token: false });
		expect(called).toContain(BIELIK);
	});

	it("says the second opinion is unavailable, calling no model, when every seat is marked busy", async () => {
		const scope = freshScope();
		await noteFailed(APERTUS, scope, { decisive: true });
		await noteFailed(BIELIK, scope, { decisive: true });
		const events = await askPanel(scope);
		expect(called).toEqual([]);
		expect(events).toEqual([{ available: false, reason: "busy" }]);
	});
});
