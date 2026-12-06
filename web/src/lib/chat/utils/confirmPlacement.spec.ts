import { describe, expect, it } from "vitest";
import { cardMarks, placeCards } from "./confirmPlacement";

describe("an approval card keeps its place when a guard rewrites the answer", () => {
	it("cuts the text where the card was raised", () => {
		expect(placeCards("Writing the file.\n\nDone.", [{ confirmId: "c1", at: 19 }])).toEqual([
			{ type: "text", content: "Writing the file.\n\n" },
			{ type: "confirm", confirmId: "c1" },
			{ type: "text", content: "Done." },
		]);
	});

	it("moves a card that lands inside a word to the end of the word", () => {
		expect(placeCards("Writing the file now.", [{ confirmId: "c1", at: 14 }])).toEqual([
			{ type: "text", content: "Writing the file" },
			{ type: "confirm", confirmId: "c1" },
			{ type: "text", content: " now." },
		]);
	});

	it("keeps a card past the end of shorter text after the text", () => {
		expect(placeCards("Short.", [{ confirmId: "c1", at: 40 }])).toEqual([
			{ type: "text", content: "Short." },
			{ type: "confirm", confirmId: "c1" },
		]);
	});

	it("keeps two cards in the order they were raised", () => {
		const pieces = [
			{ type: "text", content: "One. " },
			{ type: "confirm", confirmId: "a" },
			{ type: "text", content: "Two. " },
			{ type: "confirm", confirmId: "b" },
			{ type: "text", content: "Three." },
		];
		const marks = cardMarks(pieces);
		expect(marks).toEqual([
			{ confirmId: "a", at: 5 },
			{ confirmId: "b", at: 10 },
		]);
		expect(placeCards("One. Two. Three.", marks)).toEqual(pieces);
	});
});
