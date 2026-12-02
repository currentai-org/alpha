import { describe, it, expect } from "vitest";
import { shouldRunSearch, resolveTriggerStrategy, SEARCH_TRIGGER_STRATEGY } from "./triggerStrategy";

describe("resolveTriggerStrategy — env value → strategy", () => {
	it("accepts the three strategies (case/space-insensitive)", () => {
		expect(resolveTriggerStrategy("tool")).toBe("tool");
		expect(resolveTriggerStrategy("MODEL")).toBe("model");
		expect(resolveTriggerStrategy(" margin ")).toBe("margin");
	});
	it("an unset, empty, unknown or retired value means the model classifier, so no deployment decides by regex alone", () => {
		expect(SEARCH_TRIGGER_STRATEGY).toBe("model");
		for (const raw of [undefined, null, "", "agentic", "heuristic"]) {
			expect(resolveTriggerStrategy(raw)).toBe("model");
		}
	});
});

describe("shouldRunSearch — signal composition", () => {
	// "does the chat I'm having now carry over at sign-in?" matches the regex's bare "now",
	// and the classifier, which reads the whole question, says no and wins.
	it("under model and tool, a classifier no is not overridden by a recency-regex hit", () => {
		for (const strategy of ["model", "tool"] as const) {
			expect(
				shouldRunSearch({ heuristicHit: true, classifierHit: false, classifierOk: true, strategy })
			).toBe(false);
		}
	});

	it("under model and tool, the recency regex decides only when the classifier gave no verdict", () => {
		for (const strategy of ["model", "tool"] as const) {
			for (const heuristicHit of [true, false]) {
				expect(
					shouldRunSearch({ heuristicHit, classifierHit: false, classifierOk: false, strategy })
				).toBe(heuristicHit);
				expect(shouldRunSearch({ heuristicHit, strategy })).toBe(heuristicHit);
			}
		}
	});

	it("under model strategy, the classifier's verdict decides", () => {
		expect(shouldRunSearch({ heuristicHit: false, classifierHit: true, strategy: "model" })).toBe(
			true
		);
		expect(shouldRunSearch({ heuristicHit: false, classifierHit: false, strategy: "model" })).toBe(
			false
		);
	});

	// "margin" — the embedding gate is the ONLY decider. Neither regex is consulted: the
	// gate alone covers every holdout bucket they cover, explicit asks included. When the gate gives no
	// verdict (classifierOk === false) the turn SEARCHES, because a missed search costs more than an
	// extra one; the caller logs each such turn as a departure.
	it("under margin, the gate's verdict decides and the recency regex is ignored either way", () => {
		expect(shouldRunSearch({ heuristicHit: false, classifierHit: true, strategy: "margin" })).toBe(
			true
		);
		expect(shouldRunSearch({ heuristicHit: true, classifierHit: false, strategy: "margin" })).toBe(
			false
		);
	});

	it("under margin, no verdict from the gate means search, whatever the recency regex says", () => {
		for (const heuristicHit of [true, false]) {
			expect(
				shouldRunSearch({ heuristicHit, classifierHit: false, classifierOk: false, strategy: "margin" })
			).toBe(true);
		}
	});

	it("under margin, the explicit-lookup regex cannot override the gate's no", () => {
		expect(
			shouldRunSearch({
				heuristicHit: false,
				classifierHit: false,
				strategy: "margin",
				explicitLookupHit: true,
			})
		).toBe(false);
	});

	// explicitLookupHit (isExplicitLookupRequest — see recency.ts) is a SEPARATE signal from
	// heuristicHit: the user's own stated ask to search. A follow-up like "why not look online to find
	// out?" matches the recency heuristic, but a classifier seeing only the bare follow-up can say no.
	// In force for the strategies whose decider can miss it.
	it("an explicit lookup ask overrides the model strategy", () => {
		expect(
			shouldRunSearch({
				heuristicHit: false,
				classifierHit: false,
				strategy: "model",
				explicitLookupHit: true,
			})
		).toBe(true);
	});

	it("omitting explicitLookupHit changes nothing (existing behavior is untouched)", () => {
		expect(shouldRunSearch({ heuristicHit: true, classifierHit: false, strategy: "margin" })).toBe(
			false
		);
	});
});
