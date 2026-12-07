import { describe, expect, it } from "vitest";
import { cutFilesNotice } from "./cutFilesNotice";

describe("cutFilesNotice", () => {
	it("is absent when nothing in the message just sent was cut", () => {
		expect(cutFilesNotice([])).toBeUndefined();
	});

	it("names a cut paste and how much of it the answer used", () => {
		expect(cutFilesNotice([{ name: null, kept: 61230, total: 100154 }])).toBe(
			"Your paste was too long for one message, so the answer used only its first 61,230 of 100,154 characters."
		);
	});

	it("names each cut file, including one cut to nothing", () => {
		const notice = cutFilesNotice([
			{ name: "report.csv", kept: 4000, total: 250000 },
			{ name: "notes.txt", kept: 0, total: 9000 },
		]);
		expect(notice).toContain('"report.csv" was too long for one message, so the answer used only its first 4,000 of 250,000 characters.');
		expect(notice).toContain('"notes.txt" was too long for one message, so the answer used none of its text.');
	});
});
