/**
 * The admin's Features page lists the boxes setup.sh offered, each on or off as setup.sh recorded it.
 * Each test names the promise it keeps.
 */
import { describe, expect, it } from "vitest";
import manifest from "../../../../../deploy/features.json";
import { featureBoxes } from "./featureBoxes";

const pieces = manifest.features.map((f) => f.id);

describe("admin feature boxes", () => {
	it("lists every piece in the manifest, in its order", () => {
		expect(featureBoxes("chat=mistral").map((b) => b.id)).toEqual(pieces);
	});

	it("shows a recorded choice as on, with how the app reaches it", () => {
		const chat = featureBoxes("chat=mistral,search=off").find((b) => b.id === "chat");
		expect(chat?.state).toBe("on");
		expect(chat?.chosen?.what).toBe("Mistral (La Plateforme)");
		expect(chat?.chosen?.reachedBy).toBe("an OpenAI-compatible /v1 API");
		expect(chat?.chosen?.addByUrl).toBe(true);
	});

	it("shows a piece recorded as off as off, with what is lost", () => {
		const search = featureBoxes("chat=mistral,search=off").find((b) => b.id === "search");
		expect(search?.state).toBe("off");
		expect(search?.chosen).toBeNull();
		expect(search?.off).toBe(manifest.features.find((f) => f.id === "search")?.off);
	});

	it("says not recorded, and guesses nothing, when setup.sh wrote no line", () => {
		for (const raw of [undefined, "", "  "]) {
			expect(new Set(featureBoxes(raw).map((b) => b.state))).toEqual(new Set(["not recorded"]));
		}
	});

	it("marks a piece missing from the line as not recorded", () => {
		expect(featureBoxes("chat=mistral").find((b) => b.id === "db")?.state).toBe("not recorded");
	});
});
