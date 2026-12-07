import { describe, expect, it } from "vitest";
import { gitHead } from "./gitHead.mjs";

const A = "0123456789abcdef0123456789abcdef01234567";
const B = "89abcdef0123456789abcdef0123456789abcdef";

describe("a self-host image names the branch and commit its checkout was on", () => {
	it("reads a branch checkout's commit from its loose ref", () => {
		expect(gitHead({ head: "ref: refs/heads/main\n", looseRef: (n) => (n === "refs/heads/main" ? `${A}\n` : null) })).toEqual({
			ref: "main",
			sha: A,
		});
	});

	it("falls back to packed-refs when the branch has no loose ref, as after a fresh clone", () => {
		const packedRefs = `# pack-refs with: peeled fully-peeled sorted\n${B} refs/heads/other\n${A} refs/heads/feature/x\n^${B}\n`;
		expect(gitHead({ head: "ref: refs/heads/feature/x", packedRefs })).toEqual({ ref: "feature/x", sha: A });
	});

	it("gives a detached HEAD its commit and no branch", () => {
		expect(gitHead({ head: `${A}\n` })).toEqual({ ref: "", sha: A });
	});

	it("names the branch with an empty commit when no file resolves it, rather than inventing one", () => {
		expect(gitHead({ head: "ref: refs/heads/main", packedRefs: `${B} refs/heads/other\n` })).toEqual({ ref: "main", sha: "" });
	});

	it("says nothing for a tarball with no .git", () => {
		expect(gitHead({ head: null })).toEqual({ ref: "", sha: "" });
	});
});
