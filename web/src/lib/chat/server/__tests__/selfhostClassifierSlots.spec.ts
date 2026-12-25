import { describe, expect, it } from "vitest";
import { SELFHOST_CLASSIFIER_SLOTS, selfhostClassifierSlots } from "../../../../../config/selfhostScreen.mjs";

describe("the self-host screen's slot cap follows the Shieldstral slots deploy/ sized for the box", () => {
	it("a box setup.sh gave two slots caps the screen at two", () => {
		expect(selfhostClassifierSlots({ SHIELDSTRAL_SLOTS: "2" })).toBe(2);
	});
	it("a stack that names no slot count keeps the default", () => {
		expect(selfhostClassifierSlots({})).toBe(SELFHOST_CLASSIFIER_SLOTS);
	});
	it("a value that is not a positive whole number keeps the default", () => {
		for (const v of ["", "0", "-1", "two"]) expect(selfhostClassifierSlots({ SHIELDSTRAL_SLOTS: v })).toBe(SELFHOST_CLASSIFIER_SLOTS);
	});
});
