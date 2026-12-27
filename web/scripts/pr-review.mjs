#!/usr/bin/env node
// Reviews one pull-request head and writes its verdict. Run by .github/workflows/pr-review.yml
// on every event that moves a PR's head, against the merge commit GitHub checks out: `--base` is its first
// parent (the base branch's tip), `--head` the merge itself, so the diff is exactly what would land.
//
//   node web/scripts/pr-review.mjs --base HEAD^1 --head HEAD --commits-from HEAD^2 --out <dir>
//
// Writes <dir>/verdict.json and <dir>/comment.md. Exits 0 when clean, 1 when blocking, 2 when the review
// did not finish. The diff hash it prints keys the workflow's cache, so a push that leaves the diff as
// it was (a merge-in of the base that touches none of the PR's files) reuses the verdict.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createJsonCall } from "./lib/anthropicJson.mjs";
import { claudeSignIn } from "./lib/claudeSignIn.mjs";
import {
	SCHEMA,
	checkFindings,
	chunkFiles,
	chunkPrompt,
	foldVerdict,
	renderComment,
	systemFor,
} from "./lib/prReview.mjs";

const { values: args } = parseArgs({
	options: {
		base: { type: "string" },
		head: { type: "string" },
		"commits-from": { type: "string" },
		out: { type: "string" },
		"hash-only": { type: "boolean", default: false },
		reuse: { type: "string" },
	},
});
if (!args.base || !args.head || !args.out) {
	console.error("usage: pr-review.mjs --base <ref> --head <ref> [--commits-from <ref>] --out <dir> [--hash-only]");
	process.exit(64);
}

// Opus 5.5 decides the verdict: on a set of 19 PRs with a verified defect it stopped 11, against 7 for
// Sonnet 5.5 and 3 for GLM-5.3.
const MODEL = process.env.REVIEW_MODEL || "claude-opus-5-5";
// GitHub's own answer, from the event that started the run, and whether the caller asks for the public rules anyway.
const SYSTEM = systemFor({
	visibility: process.env.REPO_VISIBILITY,
	publicRules: process.env.REVIEW_PUBLIC_RULES === "true",
});
// Lockfiles are machine-written and huge; the dependency change they record is in package.json.
const EXCLUDE = [":(exclude,glob)**/pnpm-lock.yaml", ":(exclude,glob)**/package-lock.json"];
const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

const files = git("diff", "--name-only", args.base, args.head, "--", ".", ...EXCLUDE)
	.split("\n")
	.filter(Boolean);
const fileDiffs = files.map((file) => ({ file, diff: git("diff", args.base, args.head, "--", file) }));
// The excluded files that did change, named to the model with their line counts so it never mistakes
// a lockfile left out for size for one the PR forgot to update.
const unshown = git(
	"diff",
	"--numstat",
	args.base,
	args.head,
	"--",
	":(glob)**/pnpm-lock.yaml",
	":(glob)**/package-lock.json"
)
	.split("\n")
	.filter(Boolean)
	.map((l) => {
		const [add, del, path] = l.split("\t");
		return `${path} (+${add} -${del})`;
	});
// The model, prompt and schema are in the hash too, so changing any of them reviews again rather than
// reusing a verdict the old reviewer gave.
const diffHash = createHash("sha256")
	.update(JSON.stringify([MODEL, SYSTEM, SCHEMA]))
	.update(fileDiffs.map((f) => f.diff).join("") + unshown.join("\n"))
	.digest("hex");
console.log(`diff-hash ${diffHash} (${files.length} files)`);
if (args["hash-only"]) process.exit(0);

mkdirSync(args.out, { recursive: true });
const headSha = process.env.PR_HEAD_SHA || git("rev-parse", args["commits-from"] || args.head).trim();
const commits = args["commits-from"]
	? git("log", "--format=%h %s%n%n%b", `${args.base}..${args["commits-from"]}`).trim()
	: "";

// A cached verdict for this exact diff: re-stamp it with this head and stop, with no model call. Only
// clean and blocking verdicts are ever cached, so an incomplete review is always retried.
if (args.reuse) {
	const prior = JSON.parse(readFileSync(args.reuse, "utf8"));
	if (prior.diffHash !== diffHash)
		throw new Error(`--reuse verdict is for diff ${prior.diffHash}, this head is ${diffHash}`);
	const record = { ...prior, headSha, reusedFrom: prior.headSha };
	writeFileSync(join(args.out, "verdict.json"), JSON.stringify(record, null, 2));
	writeFileSync(join(args.out, "comment.md"), renderComment(prior, { headSha, model: prior.model, reused: true }));
	console.log(`verdict ${prior.verdict}: reused from ${prior.headSha.slice(0, 10)}, same diff`);
	process.exit({ clean: 0, blocking: 1, incomplete: 2 }[prior.verdict]);
}

const { chunks, oversized } = chunkFiles(fileDiffs);
const log = (line) => console.log(line);
// A reviewer that cannot be built (no way to sign in) still runs: every chunk fails, so the verdict is incomplete
// with the reason named, never a pass.
const orFail = (make) => {
	try {
		return make();
	} catch (err) {
		return async () => {
			throw err;
		};
	}
};
const call = orFail(() =>
	createJsonCall({
		authorize: claudeSignIn({ env: process.env, log }),
		model: MODEL,
		system: SYSTEM,
		schema: SCHEMA,
		maxTokens: 8000,
		timeoutMs: 300_000,
		retries: 2,
		log,
	})
);
const review = (callFn, log) =>
	Promise.all(
		chunks.map(async (chunk, index) => {
			const names = chunk.map((c) => c.file);
			try {
				const reply = await callFn(
					chunkPrompt({ commits, chunk, index, total: chunks.length, unshown }),
					`chunk ${index + 1}/${chunks.length}`
				);
				const { kept, stray } = checkFindings(reply, names);
				for (const f of stray) log(`chunk ${index + 1}: dropped a finding on ${f.file}, which is not in this part`);
				return { ok: true, findings: kept };
			} catch (err) {
				return { ok: false, error: String(err.message || err).slice(0, 300), files: names };
			}
		})
	);

const results = await review(call, log);
const fold = foldVerdict(results, oversized);
const record = { ...fold, headSha, model: MODEL, diffHash, chunks: chunks.length, files: files.length };
writeFileSync(join(args.out, "verdict.json"), JSON.stringify(record, null, 2));
writeFileSync(join(args.out, "comment.md"), renderComment(fold, { headSha, model: MODEL }));
console.log(
	`verdict ${fold.verdict}: ${fold.findings.length} findings across ${chunks.length} chunks, ${oversized.length} oversized`
);
process.exit({ clean: 0, blocking: 1, incomplete: 2 }[fold.verdict]);
