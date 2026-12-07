import { describe, expect, it } from "vitest";
import { TURN_BUDGETS, turnReasoningEffort, type TurnBudget } from "./turnBudget";
import { composeKits } from "$lib/chat/server/mcp/serversKit";
import type { NativeToolKit } from "$lib/chat/server/endpoints/types";

const lowerSandbox = {
	ordinary: {},
	sandbox: { reasoningEffort: "low" as const },
	longTask: {},
};

describe("the reasoning effort a turn sends", () => {
	it("asks for medium effort on an ordinary turn, low on a sandbox turn, and none on a long task, which no A/B has measured", () => {
		expect(turnReasoningEffort({ chosen: undefined, defaultAllowed: true, turnType: "ordinary" })).toBe("medium");
		expect(turnReasoningEffort({ chosen: undefined, defaultAllowed: true, turnType: "sandbox" })).toBe("low");
		const longTask: TurnBudget = TURN_BUDGETS.longTask;
		expect(longTask.reasoningEffort).toBeUndefined();
		expect(turnReasoningEffort({ chosen: undefined, defaultAllowed: true, turnType: "longTask" })).toBeUndefined();
	});

	it("puts the person's own effort, and reasoning off, ahead of an ordinary turn's medium", () => {
		expect(turnReasoningEffort({ chosen: "high", defaultAllowed: false, turnType: "ordinary" })).toBe("high");
		expect(turnReasoningEffort({ chosen: undefined, defaultAllowed: false, turnType: "ordinary" })).toBeUndefined();
	});

	it("takes the turn type's effort when the person chose none and left reasoning on", () => {
		expect(
			turnReasoningEffort({ chosen: undefined, defaultAllowed: true, turnType: "sandbox", budgets: lowerSandbox })
		).toBe("low");
		expect(
			turnReasoningEffort({ chosen: undefined, defaultAllowed: true, turnType: "ordinary", budgets: lowerSandbox })
		).toBeUndefined();
	});

	it("keeps the effort the person chose over the turn type's", () => {
		expect(
			turnReasoningEffort({ chosen: "high", defaultAllowed: false, turnType: "sandbox", budgets: lowerSandbox })
		).toBe("high");
	});

	it("sends nothing where the route allows no default: reasoning off, a math turn, a model that does not reason", () => {
		expect(
			turnReasoningEffort({ chosen: undefined, defaultAllowed: false, turnType: "sandbox", budgets: lowerSandbox })
		).toBeUndefined();
	});

	it("keeps the sandbox kit's turn type when it joins the native kit", () => {
		const kit = (extra: Partial<NativeToolKit>): NativeToolKit => ({
			label: "k",
			definitions: [],
			run: async () => ({ content: "" }) as never,
			...extra,
		});
		expect(composeKits(kit({}), kit({ turnType: "sandbox" })).turnType).toBe("sandbox");
		expect(composeKits(kit({}), kit({})).turnType).toBeUndefined();
	});
});
