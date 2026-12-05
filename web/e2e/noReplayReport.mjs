// The per-spec report for no-replay-develop.yml: one row per @no-replay spec, with its failures split
// into the model host's refusals (a 429, or a 504 where no lane answered) and failures of ours.
// It reads Playwright's JSON report and quarantine-outcomes.json, which reporters/quarantineOutcomes.ts
// writes with each failure's `gateway` label. The run is red when any failure is ours, or when no test
// passed at all, since a run the host refused end to end measured nothing.

import { readFileSync } from 'node:fs';

/** Every test in a Playwright JSON report, with the spec file it sits in and its final status. */
function allTests(suites, file = '') {
	return (suites ?? []).flatMap((suite) => [
		...(suite.specs ?? []).flatMap((spec) =>
			(spec.tests ?? []).map((t) => ({
				file: spec.file ?? suite.file ?? file,
				title: spec.title,
				status: t.status
			}))
		),
		...allTests(suite.suites, suite.file ?? file)
	]);
}

const base = (path) => path.split('/').at(-1);

/**
 * @param {{ suites?: unknown[] }} report Playwright's JSON report
 * @param {{ failures?: { file: string, title: string, gateway?: string | null }[] } | null} outcomes
 */
export function summarize(report, outcomes) {
	const failures = outcomes?.failures ?? [];
	const rows = new Map();
	const row = (file) => {
		const key = base(file);
		if (!rows.has(key))
			rows.set(key, { spec: key, passed: 0, gateway: [], product: [], skipped: 0 });
		return rows.get(key);
	};
	// The sign-in setup project is a step of the run, not a spec under test.
	for (const t of allTests(report.suites).filter((t) => !t.file.endsWith('.setup.ts'))) {
		const r = row(t.file);
		if (t.status === 'expected' || t.status === 'flaky') r.passed++;
		else if (t.status === 'skipped') r.skipped++;
		else {
			const f = failures.find((x) => base(x.file) === base(t.file) && x.title.endsWith(t.title));
			// A failure the outcomes file does not name is ours: an unexplained red stays red.
			if (f?.gateway) r.gateway.push(`${t.title} (${f.gateway})`);
			else r.product.push(t.title);
		}
	}
	const list = [...rows.values()].sort((a, b) => a.spec.localeCompare(b.spec));
	const passed = list.reduce((n, r) => n + r.passed, 0);
	const product = list.reduce((n, r) => n + r.product.length, 0);
	const gateway = list.reduce((n, r) => n + r.gateway.length, 0);
	const red = product > 0 || passed === 0;
	return { rows: list, passed, product, gateway, red };
}

export function markdown(summary) {
	const lines = [
		'| spec | passed | failed, ours | failed, model host |',
		'| --- | --- | --- | --- |',
		...summary.rows.map(
			(r) =>
				`| ${r.spec} | ${r.passed} | ${r.product.join('<br>') || '0'} | ${r.gateway.join('<br>') || '0'} |`
		)
	];
	const verdict = summary.red
		? summary.product > 0
			? `RED: ${summary.product} failure(s) of ours.`
			: 'RED: no test passed, so the run measured nothing.'
		: summary.gateway > 0
			? `GREEN with ${summary.gateway} failure(s) the model host caused; none of ours.`
			: 'GREEN: every test passed.';
	return `${verdict}\n\n${lines.join('\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [reportPath, outcomesPath] = process.argv.slice(2);
	const report = JSON.parse(readFileSync(reportPath, 'utf8'));
	let outcomes = null;
	try {
		outcomes = JSON.parse(readFileSync(outcomesPath, 'utf8'));
	} catch {
		// Missing outcomes leave every failure ours.
	}
	const summary = summarize(report, outcomes);
	process.stdout.write(markdown(summary));
	process.exit(summary.red ? 1 : 0);
}
