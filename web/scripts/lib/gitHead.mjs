// The branch and commit a checkout is on, read from the three files of its .git directory that name
// them: HEAD, the loose ref it points at, and packed-refs. No git binary and no object database, so
// the image build can learn its own commit from a named build context holding only those files
// (web/Dockerfile, the `gitmeta` stage). A detached HEAD has a commit and no branch.
const SHA = /^[0-9a-f]{40}$/;

/**
 * @param {{ head: string | null, packedRefs?: string | null, looseRef?: (name: string) => string | null }} files
 * @returns {{ ref: string, sha: string }} empty strings for what the files don't say
 */
export function gitHead({ head, packedRefs = null, looseRef = () => null }) {
	const line = (head ?? "").trim();
	if (SHA.test(line)) return { ref: "", sha: line };
	const name = /^ref:\s*(refs\/\S+)$/.exec(line)?.[1];
	if (!name) return { ref: "", sha: "" };
	const ref = name.replace(/^refs\/heads\//, "");
	const loose = (looseRef(name) ?? "").trim();
	if (SHA.test(loose)) return { ref, sha: loose };
	const packed = (packedRefs ?? "")
		.split("\n")
		.map((l) => l.trim().split(/\s+/))
		.find(([sha, refName]) => refName === name && SHA.test(sha ?? ""));
	return { ref, sha: packed?.[0] ?? "" };
}
