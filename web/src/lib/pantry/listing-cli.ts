// Checks one submission file and prints the report. From web/:
//
//   npx vite-node src/lib/pantry/listing-cli.ts ../pantry/examples/model.example-parrot.yaml
//
// Exits 0 for a pass, 1 for a submission that fails, 2 for wrong usage. It is a file of its own, not a
// "run directly?" test in listing.ts, because vite-node hides the entry file: that test would skip the check
// and still exit 0.

import { checkListingFile, formatReport } from './listing';
import { loadBlocks } from './load';

const files = process.argv.slice(2);
if (files.length !== 1) {
	console.error('Usage: npx vite-node src/lib/pantry/listing-cli.ts <submission.yaml>');
	process.exitCode = 2;
} else {
	const report = checkListingFile(files[0], new Set(loadBlocks().map((b) => b.id)));
	console.log(formatReport(report));
	process.exitCode = report.passed ? 0 : 1;
}
