import { describe, it, expect } from "vitest";
import { reasoningDefaultAllowed, resolveReasoningEffort } from "./reasoningEffortMode";

describe("resolveReasoningEffort — a stored override cannot outrank the model's own capability", () => {
	it("THE HOLE THIS CLOSES: a stale/leftover override of true does not reach a non-reasoning model", () => {
		expect(
			resolveReasoningEffort({ supportsReasoning: false, override: true, effort: "high" })
		).toBeUndefined();
	});

	it("a non-reasoning model gets no reasoning_effort even with no override at all", () => {
		expect(
			resolveReasoningEffort({ supportsReasoning: false, override: undefined, effort: "high" })
		).toBeUndefined();
	});

	it("a reasoning-capable model defaults ON (no override needed) and forwards the effort", () => {
		expect(
			resolveReasoningEffort({ supportsReasoning: true, override: undefined, effort: "medium" })
		).toBe("medium");
	});

	it("a reasoning-capable model honours an explicit off override", () => {
		expect(
			resolveReasoningEffort({ supportsReasoning: true, override: false, effort: "medium" })
		).toBeUndefined();
	});

	it("a reasoning-capable model honours an explicit on override", () => {
		expect(
			resolveReasoningEffort({ supportsReasoning: true, override: true, effort: "low" })
		).toBe("low");
	});
});

describe("reasoningDefaultAllowed — a turn-type default never undoes a choice someone made", () => {
	const base = { supportsReasoning: true, override: undefined, effort: undefined, routed: false };

	it("allows a default for a reasoning model the person left alone", () => {
		expect(reasoningDefaultAllowed(base)).toBe(true);
	});

	it("allows none when the person turned reasoning off", () => {
		expect(reasoningDefaultAllowed({ ...base, override: false })).toBe(false);
	});

	it("allows none when the person chose an effort", () => {
		expect(reasoningDefaultAllowed({ ...base, effort: "high" })).toBe(false);
	});

	it("allows none for a model that does not reason, or a turn routed to another model", () => {
		expect(reasoningDefaultAllowed({ ...base, supportsReasoning: false })).toBe(false);
		expect(reasoningDefaultAllowed({ ...base, routed: true })).toBe(false);
	});
});
