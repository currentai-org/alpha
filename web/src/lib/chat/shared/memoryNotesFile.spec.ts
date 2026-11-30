import { describe, expect, it } from "vitest";
import { memoryNotesFile, parseMemoryNotesFile } from "./memoryNotesFile";

describe("memory notes taken out of one Alpha go back into another unchanged", () => {
	it("an exported file imports as the same notes", () => {
		const notes = [
			{ title: "About me", body: "Vegetarian.\nCooks for two.", everyConversation: true },
			{ title: "Bike", body: "A 2019 Brompton.", everyConversation: false },
		];
		expect(parseMemoryNotesFile(memoryNotesFile(notes))).toEqual({ notes });
	});

	it("a file that is not an export, or is from a newer Alpha, is refused with a reason", () => {
		expect(parseMemoryNotesFile("not json")).toHaveProperty("refused");
		expect(parseMemoryNotesFile(JSON.stringify({ conversations: [] }))).toHaveProperty("refused");
		expect(parseMemoryNotesFile(JSON.stringify({ format: "alpha-memory-notes", schemaVersion: 99, notes: [] }))).toHaveProperty("refused");
	});
});
