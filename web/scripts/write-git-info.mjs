// Run in the image build (web/Dockerfile): writes build/git.json with the branch and commit the
// `gitmeta` build context names (lib/gitHead.mjs), for scripts/serve.mjs to fill in GIT_REF and
// GIT_SHA from when the operator set neither. With no context (the published image, which passes
// both as build arguments, or a tarball) the files are absent and both come out empty.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitHead } from "./lib/gitHead.mjs";

const dir = process.argv[2] ?? "/gitmeta";
const read = (p) => {
	try {
		return readFileSync(join(dir, p), "utf8");
	} catch {
		return null;
	}
};
const info = gitHead({ head: read("HEAD"), packedRefs: read("packed-refs"), looseRef: read });
writeFileSync(new URL("../build/git.json", import.meta.url), `${JSON.stringify(info)}\n`);
console.log(`[git-info] ref=${info.ref || "(none)"} sha=${info.sha || "(none)"}`);
