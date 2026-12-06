// Fails when anything under a test-results directory still holds a secret a test sent from the
// browser: an env secret in any file, or a session cookie or bearer token left in a trace.zip. Run
// before a workflow uploads that directory, so a reporter missing from a CLI `--reporter` list stops
// the upload instead of publishing the trace. Prints where and what kind, never the value.
//
//   pnpm exec vite-node e2e/checkTraceArtifacts.ts test-results
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TRACE_SECRET_ENV, traceLeaks } from './reporters/redactTraceSecrets';

const dir = process.argv[2] ?? 'test-results';
const found: string[] = [];
let traces = 0;

for (const rel of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
	const path = join(dir, rel);
	let data: Buffer;
	try {
		data = readFileSync(path);
	} catch {
		continue; // a directory
	}
	if (rel.endsWith('.zip')) {
		traces++;
		for (const { entry, kind } of traceLeaks(data)) found.push(`${path} (${entry}): ${kind}`);
		continue;
	}
	const text = data.toString('utf8');
	for (const k of TRACE_SECRET_ENV) {
		const v = process.env[k];
		if (v && text.includes(v)) found.push(`${path}: ${k}`);
	}
}

if (found.length) {
	console.error(`${found.length} secret(s) left in ${dir}; not uploading it:\n${found.join('\n')}`);
	process.exit(1);
}
console.log(`no secret in ${dir} (${traces} trace(s) read)`);
