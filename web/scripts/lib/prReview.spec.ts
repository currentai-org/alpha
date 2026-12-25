import { describe, expect, it } from "vitest";
import { checkFindings, chunkFiles, chunkPrompt, foldVerdict, renderComment, systemFor } from "./prReview.mjs";

const fd = (file: string, bytes: number) => ({ file, diff: "x".repeat(bytes) });
const blocking = { severity: "blocking", file: "a.ts", summary: "s", failure_scenario: "f" };
const advisory = { severity: "advisory", file: "a.ts", summary: "s", failure_scenario: "f" };

describe("PR review gate", () => {
	const PUBLIC_RULE = "names a\nprivate host";

	it("tells the reviewer a public repository is public, and holds its text to the public rules", () => {
		expect(systemFor({ visibility: "public" })).toContain("This repository is public and read by strangers.");
		expect(systemFor({ visibility: "public" })).toContain(PUBLIC_RULE);
	});

	it.each(["private", "internal"])(
		"tells the reviewer a %s repository is that, without the public rules",
		(visibility) => {
			const system = systemFor({ visibility });
			expect(system).toContain(`GitHub reports this repository as ${visibility}`);
			expect(system).not.toContain("is public");
			expect(system).not.toContain(PUBLIC_RULE);
		}
	);

	it("keeps the public rules in a private repository whose caller asks for them", () => {
		const system = systemFor({ visibility: "private", publicRules: true });
		expect(system).toContain("GitHub reports this repository as private");
		expect(system).toContain(PUBLIC_RULE);
	});

	it.each([undefined, "", "unheard-of"])("keeps the public rules when GitHub's answer is %j", (visibility) => {
		expect(systemFor({ visibility })).toContain(PUBLIC_RULE);
	});

	it("puts every file in exactly one chunk or names it as oversized, never dropping one", () => {
		const input = [fd("a", 60), fd("b", 60), fd("big", 200), fd("c", 60), fd("d", 30)];
		const { chunks, oversized } = chunkFiles(input, 100);
		const chunked = chunks.flat().map((c) => c.file);
		expect(oversized).toEqual(["big"]);
		expect([...chunked, ...oversized].sort()).toEqual(["a", "b", "big", "c", "d"]);
		expect(new Set(chunked).size).toBe(chunked.length);
		for (const c of chunks) expect(c.reduce((n, x) => n + x.diff.length, 0)).toBeLessThanOrEqual(100);
	});

	it("names every file past the part limit instead of reviewing it or dropping it", () => {
		const input = ["a", "b", "c", "d", "e"].map((f) => fd(f, 60));
		const { chunks, oversized } = chunkFiles(input, 100, 2);
		expect(chunks.map((c) => c.map((x) => x.file))).toEqual([["a"], ["b"]]);
		expect(oversized).toEqual(["c", "d", "e"]);
	});

	it("tells a split part which files it covers, and a whole diff nothing about parts", () => {
		const chunk = [fd("a.ts", 3)];
		expect(chunkPrompt({ commits: "c", chunk, index: 1, total: 3 })).toContain(
			"part 2, which covers only these files:\na.ts"
		);
		expect(chunkPrompt({ commits: "c", chunk, index: 0, total: 1 })).not.toContain("part");
	});

	it("drops a finding that names a file outside its chunk rather than trusting it", () => {
		const { kept, stray } = checkFindings({ findings: [blocking, { ...blocking, file: "elsewhere.ts" }] }, ["a.ts"]);
		expect(kept).toEqual([blocking]);
		expect(stray.map((f) => f.file)).toEqual(["elsewhere.ts"]);
	});

	it("is blocking when any chunk has a blocking finding, and clean when all are advisory", () => {
		expect(
			foldVerdict([
				{ ok: true, findings: [advisory] },
				{ ok: true, findings: [blocking] },
			]).verdict
		).toBe("blocking");
		expect(
			foldVerdict([
				{ ok: true, findings: [advisory] },
				{ ok: true, findings: [] },
			]).verdict
		).toBe("clean");
	});

	it("reports incomplete, never clean, when one chunk's call failed and the rest came back clean", () => {
		const fold = foldVerdict([
			{ ok: true, findings: [] },
			{ ok: false, error: "Anthropic API 529: overloaded", files: ["b.ts"] },
		]);
		expect(fold.verdict).toBe("incomplete");
		expect(fold.errors).toEqual([{ error: "Anthropic API 529: overloaded", files: ["b.ts"] }]);
	});

	it("names the head it reviewed, and lists unreviewed and oversized files in the comment", () => {
		const fold = foldVerdict([{ ok: false, error: "no key", files: ["b.ts"] }], ["huge.json"]);
		const md = renderComment(fold, { headSha: "0123456789abcdef", model: "m" });
		expect(md).toContain("`0123456789`");
		expect(md).toContain("unreviewed");
		expect(md).toContain("`b.ts`: no key");
		expect(md).toContain("`huge.json`");
	});
});
