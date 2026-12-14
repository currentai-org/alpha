import { describe, it, expect } from "vitest";
import { capScreenHistory, SCREEN_HISTORY_CAP, SCREEN_HISTORY_STEP } from "./guardScreenTypes";

// under `guard-history-cap` the input screen reads the newest user message whole plus the
// end of the earlier ones, up to SCREEN_HISTORY_CAP in total. The newest is never cut, and the history's
// start moves in steps of SCREEN_HISTORY_STEP.
describe("capScreenHistory", () => {
	it("keeps the newest message whole after the END of the earlier history, started at a whole step and within the cap", () => {
		const older = "a".repeat(3_000);
		const recent = "b".repeat(2_500);
		const newest = "c".repeat(1_000);
		const whole = [older, recent, newest].join("\n\n");
		const out = capScreenHistory([older, recent, newest]);

		expect(out).toBe(whole.slice(SCREEN_HISTORY_STEP));
		expect(out.length).toBeLessThanOrEqual(SCREEN_HISTORY_CAP);
		expect(out.endsWith(`\n\n${newest}`)).toBe(true);
		expect(out).not.toContain("a");
	});

	it("starts most turns of a growing chat where the turn before started, so the classifier can reuse what it read", () => {
		const texts: string[] = [];
		let before = "";
		let moved = 0;
		for (let turn = 0; turn < 40; turn++) {
			texts.push(`${turn} `.padEnd(600, "x"));
			const out = capScreenHistory(texts);
			expect(out.length).toBeLessThanOrEqual(SCREEN_HISTORY_CAP);
			expect(out.endsWith(texts[turn])).toBe(true);
			if (!out.startsWith(before)) moved++;
			before = out;
		}
		// 40 messages of 600 characters pass the cap by 20,078, which is seven steps.
		expect(moved).toBe(7);
	});

	it("returns the uncapped join, byte for byte, when the whole history fits under the cap", () => {
		const texts = ["first", "second", "third"];
		expect(capScreenHistory(texts)).toBe(texts.join("\n\n"));
	});

	it("screens a newest message of the cap or longer whole and alone, never cut and with no history", () => {
		const history = "h".repeat(500);
		const atCap = "n".repeat(SCREEN_HISTORY_CAP);
		const overCap = "n".repeat(SCREEN_HISTORY_CAP * 3);
		expect(capScreenHistory([history, atCap])).toBe(atCap);
		expect(capScreenHistory([history, overCap])).toBe(overCap);
	});

	it("returns the newest message alone when there is no history, and an empty string for no messages", () => {
		expect(capScreenHistory(["only"])).toBe("only");
		expect(capScreenHistory([])).toBe("");
	});

	it("adds no history when the step lands on the newest message or its separator", () => {
		expect(capScreenHistory(["hist", "n".repeat(8)], 10, 1)).toBe("n".repeat(8));
		expect(capScreenHistory(["hist", "n".repeat(7)], 10, 1)).toBe(`t\n\n${"n".repeat(7)}`);
		expect(capScreenHistory(["hist", "n".repeat(7)], 10, 4)).toBe("n".repeat(7));
	});
});
