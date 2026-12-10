import { describe, expect, it } from "vitest";
import { isMinorSibling, versionedName } from "./modelVersion";

describe("isMinorSibling: the same model at another minor version of one major", () => {
	it("holds for two minors of one major, and for nothing else", () => {
		expect(isMinorSibling("speakleash/Bielik-11B-v3.0-Instruct", "speakleash/Bielik-11B-v3.2-Instruct")).toBe(true);
		expect(isMinorSibling("speakleash/Bielik-11B-v3.0-Instruct", "speakleash/Bielik-11B-v3.0-Instruct")).toBe(false);
		expect(isMinorSibling("speakleash/Bielik-11B-v3.0-Instruct", "speakleash/Bielik-11B-v4.0-Instruct")).toBe(false);
		expect(isMinorSibling("speakleash/Bielik-11B-v3.0-Instruct", "speakleash/Bielik-7B-v3.2-Instruct")).toBe(false);
		expect(isMinorSibling("gpt-4o", "gpt-4o-2024-08-06")).toBe(false);
	});
});

describe("versionedName: a label naming the version that answers", () => {
	it("replaces a trailing version with the served one, and appends it to a name with none", () => {
		expect(versionedName("Bielik 11B v3", "speakleash/Bielik-11B-v3.2-Instruct")).toBe("Bielik 11B v3.2");
		expect(versionedName("Bielik 11B v3.0", "speakleash/Bielik-11B-v3.2-Instruct")).toBe("Bielik 11B v3.2");
		expect(versionedName("Bielik", "speakleash/Bielik-11B-v3.2-Instruct")).toBe("Bielik v3.2");
		expect(versionedName("Bielik 11B v3", "gpt-4o")).toBe("Bielik 11B v3");
		expect(versionedName("Apertus 1.5 70B", "swiss-ai/Apertus-v1.6-70B", "swiss-ai/Apertus-v1.5-70B")).toBe("Apertus 1.6 70B");
	});
});
