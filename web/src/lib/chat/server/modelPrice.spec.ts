import { describe, it, expect, vi } from "vitest";

const warn = vi.fn();
vi.mock("$lib/chat/server/logger.js", () => ({ logger: { warn, info: vi.fn(), error: vi.fn() } }));

const { modelPrice, roundUsd, longTaskUsdCeiling } = await import("./modelPrice");
const { MODEL_PRICES } = await import("../../../../config/modelPrices");
const { PICKER_BEFORE_WITHDRAWALS } = await import("../../../../config/picker");

describe("every model a site can serve has a price entry", () => {
	// Withdrawn models included: bringing one back is one deletion, and it must come back priced or unpriced.
	const served = [...new Set(Object.values(PICKER_BEFORE_WITHDRAWALS).flat())];

	it.each(served)("%s is priced or marked unpriced with a reason", (id) => {
		const entry = MODEL_PRICES[id];
		expect(entry, `${id} has no entry in config/modelPrices.ts`).toBeDefined();
		if ("unpriced" in entry) expect(entry.unpriced.trim()).not.toBe("");
		else {
			expect(entry.inputUsdPerM).toBeGreaterThanOrEqual(0);
			expect(entry.outputUsdPerM).toBeGreaterThanOrEqual(0);
			expect(entry.source).toMatch(/^https:\/\//);
			expect(entry.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		}
	});
});

describe("a model's price", () => {
	it("is undefined for a model the committed table marks unpriced and the env does not price", () => {
		expect(modelPrice("mistral-medium-2604", {})).toBeUndefined();
		expect(modelPrice("a-model-nobody-listed", {})).toBeUndefined();
	});

	it("comes from MODEL_PRICES_USD_PER_M for any model, over the committed entry", () => {
		const env = { MODEL_PRICES_USD_PER_M: JSON.stringify({ "mistral-medium-2604": { input: 0.4, output: 2 }, "my-local-model": { input: 0, output: 0 } }) };
		expect(modelPrice("mistral-medium-2604", env)).toEqual({ inputUsdPerM: 0.4, outputUsdPerM: 2 });
		expect(modelPrice("my-local-model", env)).toEqual({ inputUsdPerM: 0, outputUsdPerM: 0 });
	});

	it("prices an id pinned to a provider as its bare id", () => {
		const env = { MODEL_PRICES_USD_PER_M: JSON.stringify({ "some/model": { input: 1, output: 3 } }) };
		expect(modelPrice("some/model:fastest", env)).toEqual({ inputUsdPerM: 1, outputUsdPerM: 3 });
	});

	it("skips an env entry without two non-negative numbers, and says so", () => {
		const env = { MODEL_PRICES_USD_PER_M: JSON.stringify({ good: { input: 1, output: 2 }, bad: { input: "1", output: 2 }, negative: { input: -1, output: 2 } }) };
		expect(modelPrice("good", env)).toEqual({ inputUsdPerM: 1, outputUsdPerM: 2 });
		expect(modelPrice("bad", env)).toBeUndefined();
		expect(modelPrice("negative", env)).toBeUndefined();
		expect(warn).toHaveBeenCalledWith({ skipped: ["bad", "negative"] }, expect.stringContaining("MODEL_PRICES_USD_PER_M"));
	});

	it("is undefined for every model when the env value is not JSON", () => {
		expect(modelPrice("good", { MODEL_PRICES_USD_PER_M: "{not json" })).toBeUndefined();
	});

	it("prices a round by its prompt and completion tokens", () => {
		expect(roundUsd({ inputUsdPerM: 0.4, outputUsdPerM: 2 }, 1_000_000, 500_000)).toBeCloseTo(1.4, 10);
	});
});

describe("the long-task dollar ceiling", () => {
	it("is a positive number of dollars from LONG_TASK_USD_PER_TASK", () => {
		expect(longTaskUsdCeiling({ LONG_TASK_USD_PER_TASK: "0.5" })).toBe(0.5);
	});

	it("is absent when unset, zero, negative or not a number", () => {
		for (const v of [undefined, "", "0", "-1", "one"]) expect(longTaskUsdCeiling({ LONG_TASK_USD_PER_TASK: v })).toBeUndefined();
	});
});
