// Playwright config for e2e/selfhost-longtask.spec.ts, kept apart from the scenario suite like
// selfhost-files.config.ts: the suite's testDir is ./scenarios, so no PR check, gallery run or persona run
// collects this spec. It needs the deploy stack with the agent profile, the worker and aimock running, which
// .github/deploy-agent-smoke.sh brings up and then runs this spec against.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /selfhost-longtask\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 300_000,
	reporter: [['list']],
	outputDir: '../test-results/selfhost-longtask',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
