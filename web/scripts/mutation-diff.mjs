#!/usr/bin/env node
// Diff-scoped mutation testing for a PR, the shape Google runs at scale: mutate only the
// lines a change touches, and put what survives in front of the author while they are in the file
// (Petrović et al., "Practical Mutation Testing at Scale", arXiv 2102.11378).
//
//   mutation-diff.mjs ranges --base <ref> --files a.ts,b.svelte
//     prints Stryker's --mutate value: "a.ts:12-20,a.ts:40-40,b.svelte:3-9", or nothing when the
//     candidates' changes are deletions only.
//   mutation-diff.mjs report --json reports/mutation/mutation.json --out comment.md
//     writes the PR comment and exits 1 when any mutant on a changed line survived or ran no test.
//
// A mutant that no test can kill (an equivalent mutant) is silenced in the source, where the reason
// stays visible: `// Stryker disable next-line <Mutator>: <why>`. Stryker then reports it Ignored,
// and this script does not count it.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const COMMENT_MARKER = "<!-- mutation-diff -->";
const FAILING = new Set(["Survived", "NoCoverage"]);

/** Turns `git diff -U0` output into inclusive line ranges of the new file, per path. */
export function parseChangedRanges(diff) {
	const ranges = new Map();
	let path = null;
	for (const line of diff.split("\n")) {
		const file = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
		if (file) {
			path = file[1] === "/dev/null" ? null : file[1];
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (!hunk || !path) continue;
		const start = Number(hunk[1]);
		const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
		if (count === 0) continue; // a pure deletion leaves no new line to mutate
		if (!ranges.has(path)) ranges.set(path, []);
		ranges.get(path).push([start, start + count - 1]);
	}
	return ranges;
}

/** Stryker's --mutate value for the changed ranges of the given files (paths relative to web/). */
export function mutateArg(ranges, files, prefix = "web/") {
	const parts = [];
	for (const f of files) {
		for (const [a, b] of ranges.get(prefix + f) ?? []) parts.push(`${f}:${a}-${b}`);
	}
	return parts.join(",");
}

/** Mutants from a Stryker JSON report that survived or ran no test, sorted by file and line. */
export function failingMutants(report) {
	const out = [];
	for (const [file, { mutants = [] }] of Object.entries(report.files ?? {})) {
		for (const m of mutants) {
			if (!FAILING.has(m.status)) continue;
			out.push({
				file,
				line: m.location.start.line,
				status: m.status,
				mutator: m.mutatorName,
				replacement: m.replacement ?? "",
			});
		}
	}
	return out.sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line);
}

function counts(report) {
	const c = {};
	for (const { mutants = [] } of Object.values(report.files ?? {})) {
		for (const m of mutants) c[m.status] = (c[m.status] ?? 0) + 1;
	}
	return c;
}

const oneLine = (s) => s.replace(/\s+/g, " ").trim().slice(0, 80).replaceAll("`", "'");

/** The PR comment. Lists every failing mutant, grouped one row per line. */
export function renderComment(report, runUrl = "") {
	const bad = failingMutants(report);
	const c = counts(report);
	const tally = Object.entries(c)
		.map(([k, v]) => `${v} ${k}`)
		.join(", ");
	const head = [COMMENT_MARKER, "### Mutation testing on the lines this PR changed", ""];
	if (bad.length === 0) {
		return [
			...head,
			`Every mutant on a changed line was killed or ignored (${tally || "none generated"}).`,
			runUrl && `\n[Run](${runUrl})`,
		]
			.filter(Boolean)
			.join("\n");
	}
	const rows = new Map();
	for (const m of bad) {
		const key = `${m.file}:${m.line}`;
		if (!rows.has(key)) rows.set(key, []);
		rows.get(key).push(m);
	}
	const table = ["| Line | Status | Mutation |", "| --- | --- | --- |"];
	for (const [key, ms] of rows) {
		const what = ms.map((m) => `${m.mutator} → \`${oneLine(m.replacement)}\``).join("<br>");
		table.push(`| \`${key}\` | ${[...new Set(ms.map((m) => m.status))].join(", ")} | ${what} |`);
	}
	return [
		...head,
		`${bad.length} mutant(s) on changed lines survived or ran no test (${tally}). Each one is a change to the code that no test noticed.`,
		"",
		...table,
		"",
		"Kill each with a test that fails on the mutation. If no test can (the mutation changes nothing observable), silence it at the line with `// Stryker disable next-line <Mutator>: <reason>`, which keeps the reason in the source.",
		runUrl && `\n[Run and HTML report](${runUrl})`,
	]
		.filter((l) => l !== undefined && l !== false)
		.join("\n");
}

function arg(name) {
	const i = process.argv.indexOf(`--${name}`);
	return i === -1 ? undefined : process.argv[i + 1];
}

function main() {
	const cmd = process.argv[2];
	if (cmd === "ranges") {
		const base = arg("base");
		const files = (arg("files") ?? "").split(",").filter(Boolean);
		if (!base || files.length === 0) throw new Error("ranges needs --base and --files");
		const diff = execFileSync(
			"git",
			["diff", "-U0", "--no-color", `${base}...HEAD`, "--", ...files.map((f) => `web/${f}`)],
			{
				cwd: new URL("../..", import.meta.url),
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			}
		);
		process.stdout.write(mutateArg(parseChangedRanges(diff), files));
		return 0;
	}
	if (cmd === "report") {
		const report = JSON.parse(readFileSync(arg("json") ?? "reports/mutation/mutation.json", "utf8"));
		const body = renderComment(report, arg("run-url") ?? "");
		writeFileSync(arg("out") ?? "mutation-comment.md", body + "\n");
		const n = failingMutants(report).length;
		console.log(
			n ? `${n} mutant(s) on changed lines survived or ran no test` : "no surviving mutants on changed lines"
		);
		return n ? 1 : 0;
	}
	throw new Error("usage: mutation-diff.mjs ranges|report …");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
