// Playwright config for e2e/selfhost-datasette.spec.ts, kept apart from the scenario suite like
// selfhost-voice.config.ts: the suite's testDir is ./scenarios, so no PR check, gallery run or persona run
// collects this spec. It needs selfhost/compose.yaml's `data` profile up; .github/selfhost-datasette-smoke.sh
// brings that up and then runs this spec against it.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /selfhost-datasette\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 240_000,
	reporter: [['list']],
	outputDir: '../test-results/selfhost-datasette',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
