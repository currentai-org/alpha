import { describe, it, expect, vi, beforeEach } from "vitest";

// Control the ACTIVE embedding model the loader compares against, without touching the real config.
const model = vi.hoisted(() => ({ value: "" }));
vi.mock("./rag/env", () => ({ embeddingModel: () => model.value }));

import { precomputedGuardVecs } from "./guardVectors";
import localityExamples from "./data/localityExamples.json";
import hedgeExamples from "./data/hedgeExamples.json";
import guardVectors from "./data/guard-vectors.json";

describe("precomputedGuardVecs — build-time guard vectors", () => {
	beforeEach(() => {
		// Default: the active model matches the committed artifact (the served-warm case).
		model.value = guardVectors.model;
	});

	it("returns the committed vectors when the model + texts match", () => {
		const v = precomputedGuardVecs("locality", localityExamples);
		expect(v).not.toBeNull();
		expect(v).toHaveLength(localityExamples.length);
		expect(v?.[0]).toHaveLength(guardVectors.dim);
		expect(v).toEqual(guardVectors.sets.locality.vectors);
	});

	it("serves both named sets", () => {
		expect(precomputedGuardVecs("hedge", hedgeExamples)).toEqual(guardVectors.sets.hedge.vectors);
	});

	it("null when the active embedding model differs from the artifact's (not comparable)", () => {
		model.value = "some/other-embedding-model";
		expect(precomputedGuardVecs("locality", localityExamples)).toBeNull();
	});

	it("null on an unknown set name", () => {
		expect(precomputedGuardVecs("nope", localityExamples)).toBeNull();
	});

	it("null when the live texts drift from the committed set (edit-without-rebuild)", () => {
		const drifted = [...localityExamples.slice(0, -1), "a brand new phrasing not in the artifact"];
		expect(precomputedGuardVecs("locality", drifted)).toBeNull();
	});

	it("null when the live text count differs from the committed set", () => {
		expect(precomputedGuardVecs("locality", localityExamples.slice(0, 3))).toBeNull();
	});

	it("the committed artifact is self-consistent (texts in sync, vectors dim-uniform)", () => {
		// A cheap in-suite mirror of `npm run check:guard-vectors`, so a stale-mirror regression fails a
		// normal `pnpm test` too, not only the dedicated CI script.
		expect(guardVectors.sets.locality.texts).toEqual(localityExamples);
		expect(guardVectors.sets.hedge.texts).toEqual(hedgeExamples);
		for (const set of Object.values(guardVectors.sets)) {
			expect(set.vectors).toHaveLength(set.texts.length);
			for (const vec of set.vectors) expect(vec).toHaveLength(guardVectors.dim);
		}
	});
});
