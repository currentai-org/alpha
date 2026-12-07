/**
 * An Auto turn waits as long as its model's healthy first token takes. The browser asks Auto again
 * only when the server ends a turn on the silent-model error, and the server ends it when the model's
 * endpoint gives up on a silent last lane. So this drives the endpoint an Auto turn builds
 * (`getEndpoint({ giveUpMs: autoRepickGiveUpFor(id) })`, as the conversation route does) through the
 * real failover code, with the model's lane held silent and the clock faked.
 *
 * ALIA's healthy first token runs past 20s on about a quarter of turns, so its harness row gives it
 * 40s: a 30s first token is answered by ALIA. A model with no row keeps the 20s default and gives up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Endpoint, EndpointParameters, TextGenerationStreamOutputSimplified } from "./endpoints/types";

const H = vi.hoisted(() => ({ calls: 0, silentMs: 0, text: "" }));

vi.mock("$app/env", () => ({ building: true, dev: false, browser: false, version: "test" }));
vi.mock("$lib/chat/server/config", () => ({
	config: new Proxy({}, { get: () => "" }),
	ready: Promise.resolve(),
}));
vi.mock("$lib/chat/server/flags", () => ({
	refreshFlags: async () => {},
	whenFlagsPolled: () => true,
	ensureFlagsPolled: async () => {},
	flagEnabledForUser: async () => false,
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
}));
vi.mock("$lib/chat/server/modelBusy", () => ({ noteFailed: vi.fn(), noteAnswered: vi.fn() }));
vi.mock("$lib/chat/server/logger", () => {
	const noop = () => {};
	const logger: Record<string, unknown> = { info: noop, warn: noop, error: noop, debug: noop, trace: noop, fatal: noop };
	logger.child = () => logger;
	return { logger };
});

// The model's one lane: silent for H.silentMs on every call (the hedge's second call included), then
// its first word.
vi.mock("./endpoints/endpoints", () => {
	const openai = async (): Promise<Endpoint> => async () => {
		H.calls += 1;
		return (async function* () {
			await new Promise((resolve) => setTimeout(resolve, H.silentMs));
			yield { token: { id: 0, text: H.text, logprob: 0, special: false }, generated_text: null } as unknown as TextGenerationStreamOutputSimplified;
		})();
	};
	return { default: { openai }, endpoints: { openai } };
});

// Loaded before the clock is faked: module evaluation must not wait on fake timers.
const { addEndpoint } = await import("./models");
const { autoRepickGiveUpFor } = await import("./autoRepickGate");

const ALIA = "BSC-LT/ALIA-40b-instruct";
const UNMEASURED = "test-org/no-harness-row";

async function autoTurnFirstWord(modelId: string): Promise<string> {
	const model = {
		id: modelId,
		name: modelId,
		endpoints: [{ type: "openai", baseURL: "https://lane.test/v1" }],
	} as unknown as Parameters<typeof addEndpoint>[0];
	const endpoint = await addEndpoint(model).getEndpoint({ giveUpMs: autoRepickGiveUpFor(modelId) });
	const stream = await endpoint({} as EndpointParameters);
	for await (const chunk of stream) return chunk.token.text;
	throw new Error("the stream ended with no chunk");
}

beforeEach(() => {
	vi.useFakeTimers();
	H.calls = 0;
});
afterEach(() => {
	vi.useRealTimers();
});

describe("an Auto turn waits for its model's healthy first token before the turn ends for a re-pick", () => {
	it("ALIA silent for 30s still answers the Auto turn, with no silent-model error to re-pick on", async () => {
		H.silentMs = 30_000;
		H.text = "respuesta de ALIA";
		const first = autoTurnFirstWord(ALIA);
		const settled = first.then(
			(text) => ({ text }),
			(err: unknown) => ({ err })
		);
		await vi.advanceTimersByTimeAsync(31_000);
		expect(await settled).toEqual({ text: "respuesta de ALIA" });
	});

	it("a model with no measured row, silent for 30s, ends the turn at the 20s default so Auto can ask again", async () => {
		H.silentMs = 30_000;
		H.text = "too late";
		const first = autoTurnFirstWord(UNMEASURED);
		const settled = first.then(
			(text) => ({ text }),
			(err: unknown) => ({ err })
		);
		await vi.advanceTimersByTimeAsync(21_000);
		const outcome = await settled;
		expect(outcome).toHaveProperty("err");
		expect(String((outcome as { err: unknown }).err)).toMatch(/first|silent|chunk/i);
	});
});
