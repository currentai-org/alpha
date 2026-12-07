// A card whose long task was canceled while it waited shows as canceled; a card with its own decision keeps it.
import { describe, expect, it } from "vitest";
import { canceledCards, shownDecision } from "./canceledCards.svelte";

describe("the decision a card shows", () => {
	it("is canceled for a card whose task was canceled, its own otherwise, and none for a card still asking", () => {
		canceledCards.add("gone");
		expect(shownDecision("gone", undefined)).toBe("canceled");
		expect(shownDecision("gone", "allow"), "an answer given before the cancel stands").toBe("allow");
		expect(shownDecision("open", undefined)).toBeUndefined();
	});
});
