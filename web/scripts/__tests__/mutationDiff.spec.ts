import { describe, it, expect } from "vitest";
import { parseChangedRanges, mutateArg, failingMutants, renderComment, COMMENT_MARKER } from "../mutation-diff.mjs";

const DIFF = `diff --git a/web/src/a.ts b/web/src/a.ts
--- a/web/src/a.ts
+++ b/web/src/a.ts
@@ -10,2 +10,3 @@ export function f() {
+x
@@ -40 +41 @@ y
@@ -50,3 +51,0 @@ z
diff --git a/web/src/gone.ts b/web/src/gone.ts
--- a/web/src/gone.ts
+++ /dev/null
@@ -1,4 +0,0 @@
`;

const mutant = (status: string, line: number, mutatorName = "ConditionalExpression") => ({
	id: `${status}-${line}`,
	mutatorName,
	replacement: "true",
	status,
	location: { start: { line, column: 1 }, end: { line, column: 5 } },
});

describe("parseChangedRanges", () => {
	it("reads new-file ranges, treating a missing count as one line", () => {
		expect(parseChangedRanges(DIFF).get("web/src/a.ts")).toEqual([
			[10, 12],
			[41, 41],
		]);
	});

	it("drops pure deletions and deleted files, which leave no new line to mutate", () => {
		const r = parseChangedRanges(DIFF);
		expect(r.get("web/src/a.ts")).not.toContainEqual([51, 50]);
		expect(r.has("web/src/gone.ts")).toBe(false);
	});
});

describe("mutateArg", () => {
	it("emits Stryker's file:start-end ranges relative to web/", () => {
		expect(mutateArg(parseChangedRanges(DIFF), ["src/a.ts"])).toBe("src/a.ts:10-12,src/a.ts:41-41");
	});

	it("is empty when a candidate's change was deletions only, so the workflow skips Stryker", () => {
		expect(mutateArg(parseChangedRanges(DIFF), ["src/gone.ts"])).toBe("");
	});
});

describe("failingMutants", () => {
	it("fails on Survived and NoCoverage, never on Killed, Timeout or Ignored (a reasoned disable comment)", () => {
		const report = {
			files: {
				"src/a.ts": {
					mutants: [
						mutant("Killed", 1),
						mutant("Survived", 9),
						mutant("NoCoverage", 3),
						mutant("Ignored", 4),
						mutant("Timeout", 5),
					],
				},
			},
		};
		expect(failingMutants(report).map((m) => [m.status, m.line])).toEqual([
			["NoCoverage", 3],
			["Survived", 9],
		]);
	});
});

describe("renderComment", () => {
	it("names every surviving mutant's file and line, under the marker the upsert looks for", () => {
		const body = renderComment({
			files: { "src/a.ts": { mutants: [mutant("Survived", 9), mutant("Survived", 9, "EqualityOperator")] } },
		});
		expect(body.startsWith(COMMENT_MARKER)).toBe(true);
		expect(body).toContain("`src/a.ts:9`");
		expect(body).toContain("EqualityOperator");
		expect(body).toContain("2 mutant(s)");
	});

	it("says all killed when nothing survived, rather than posting an empty table", () => {
		const body = renderComment({ files: { "src/a.ts": { mutants: [mutant("Killed", 1)] } } });
		expect(body).toContain("Every mutant on a changed line was killed");
		expect(body).not.toContain("| Line |");
	});
});
