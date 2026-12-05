// Playwright config for e2e/selfhost-spine.spec.ts, kept apart from the scenario suite like
// selfhost-files.config.ts: the suite's testDir is ./scenarios, so no PR check, gallery run or persona run
// collects this spec. It needs the deploy stack with the agent profile and the worker running, with aimock as
// the model unless SPINE_LIVE=1; .github/deploy-agent-smoke.sh brings that up and then runs this spec against it.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /selfhost-spine\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 300_000,
	reporter: [['list']],
	outputDir: '../test-results/selfhost-spine',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
