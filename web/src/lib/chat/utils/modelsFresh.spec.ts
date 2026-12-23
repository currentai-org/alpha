import { describe, expect, it } from "vitest";
import { modelsChanged } from "./modelsFresh";

const answering = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
const shown = { models: ["a", "b"], problem: null };

describe("modelsChanged", () => {
	it("notices a model added, withdrawn or moved to the front, and a problem starting or ending", async () => {
		expect(await modelsChanged(shown, answering({ models: ["a", "b", "c"], problem: null }))).toBe(true);
		expect(await modelsChanged(shown, answering({ models: ["a"], problem: null }))).toBe(true);
		expect(await modelsChanged(shown, answering({ models: ["b", "a"], problem: null }))).toBe(true);
		expect(await modelsChanged(shown, answering({ models: ["a", "b"], problem: "sign_in_required" }))).toBe(true);
	});
	it("leaves the page alone when nothing moved or the answer can't be read", async () => {
		expect(await modelsChanged(shown, answering({ ...shown }))).toBe(false);
		expect(await modelsChanged(shown, answering({}, 404))).toBe(false);
		expect(await modelsChanged(shown, (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch)).toBe(false);
	});
});
