#!/usr/bin/env node
// Grades a run of the cross-conversation isolation check (web/e2e/scenarios/cross-conversation-isolation.spec.ts)
// from the report the spec attaches to its test as an `isolation` annotation, in Playwright's JSON report.
// Isolation and recall are graded apart:
//   - any leak fails the run, and `leaks=<n>` goes to $GITHUB_OUTPUT so a later job can alert;
//   - no report fails it: the spec never reached its read-back, so nothing was checked;
//   - a path where no conversation saw its own marker fails it: that check did not run;
//   - a path below the spec's floor (80% text recall, 75% sandbox listing and download, 50% long tasks)
//     only warns: the model forgot, which is not a leak.
// A run with no sandbox conversations says the sandbox leg was skipped.
//   node isolation-verdict.mjs <report.json>    prints a Markdown summary; exits 1 on a failing verdict
import { appendFileSync, readFileSync } from 'node:fs';

const path = process.argv[2];
if (!path) {
	console.error('usage: isolation-verdict.mjs <playwright report.json>');
	process.exit(2);
}

let report;
try {
	report = JSON.parse(readFileSync(path, 'utf8'));
} catch (e) {
	report = null;
}

// The annotation sits on the test, or on its result in newer Playwright: take the first anywhere.
function find(node) {
	if (!node || typeof node !== 'object') return undefined;
	if (node.type === 'isolation' && typeof node.description === 'string') return node.description;
	for (const v of Array.isArray(node) ? node : Object.values(node)) {
		const hit = find(v);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

const text = report ? find(report) : undefined;
const out = [];
const fail = [];
const warn = [];
let leaks = '';

if (text === undefined) {
	fail.push('the isolation check left no report, so it never reached its read-back and checked nothing');
} else {
	const line = (re) => text.match(re);
	const ratio = (m) => (m ? { k: Number(m[1]), n: Number(m[2]) } : undefined);
	const sizes = line(/text conversations: (\d+), sandbox conversations: (\d+), long tasks: (\d+)/);
	const leakCount = line(/^leaks: (\d+)$/m);
	if (!sizes || !leakCount) {
		fail.push("the isolation report doesn't have the lines this verdict reads; update isolation-verdict.mjs with the spec");
	} else {
		leaks = leakCount[1];
		const files = Number(sizes[2]);
		const longTasks = Number(sizes[3]);
		const checks = [
			{ name: 'text recall on turn 2', floor: 0.8, r: ratio(line(/text, recall: (\d+)\/(\d+)/)) }
		];
		if (files > 0) {
			checks.push(
				{ name: 'sandbox listing', floor: 0.75, r: ratio(line(/listing hash (\d+)\/(\d+)/)) },
				{ name: 'sandbox download', floor: 0.75, r: ratio(line(/download (\d+)\/(\d+)/)) }
			);
			if (longTasks > 0)
				checks.push({ name: 'long-task listing', floor: 0.5, r: ratio(line(/long-task note (\d+)\/(\d+)/)) });
		}
		out.push(`**Isolation:** ${leaks === '0' ? 'no leak' : `${leaks} leak(s)`} across ${sizes[1]} text and ${files} sandbox conversation(s).`);
		if (Number(leaks) > 0) fail.push(`${leaks} leak(s): one conversation saw another's marker, id or file`);
		const recall = [];
		for (const c of checks) {
			if (!c.r) {
				fail.push(`the report has no count for ${c.name}`);
				continue;
			}
			recall.push(`${c.name} ${c.r.k}/${c.r.n}`);
			if (c.r.n > 0 && c.r.k === 0) fail.push(`${c.name}: 0/${c.r.n}, so that check did not run`);
			else if (c.r.k < Math.ceil(c.floor * c.r.n))
				warn.push(`${c.name}: ${c.r.k}/${c.r.n}, under the ${c.floor * 100}% floor (a miss, not a leak)`);
		}
		out.push(`**Recall:** ${recall.join(', ')}.`);
		if (files === 0) out.push('**Sandbox leg skipped:** SCENARIO_SANDBOX_URL or SCENARIO_AGENT_SERVICE_TOKEN is not set.');
	}
	out.push('', '```', text, '```');
}

for (const w of warn) console.log(`::warning title=isolation recall::${w}`);
for (const f of fail) console.log(`::error title=isolation::${f}`);
const summary = [...fail.map((f) => `- ❌ ${f}`), ...warn.map((w) => `- ⚠️ ${w}`), ...out].join('\n');
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `leaks=${leaks}\n`);
process.exit(fail.length ? 1 : 0);
