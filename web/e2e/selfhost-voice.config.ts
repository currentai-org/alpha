// Playwright config for e2e/selfhost-voice.spec.ts, kept apart from the scenario suite like
// selfhost-spine.config.ts: the suite's testDir is ./scenarios, so no PR check, gallery run or persona run
// collects this spec. It needs deploy/compose.yaml's speech and dictation profiles up with aimock as the
// model; .github/deploy-dictation-smoke.sh browser brings that up and then runs this spec against it.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /selfhost-voice\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 240_000,
	reporter: [['list']],
	outputDir: '../test-results/selfhost-voice',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
