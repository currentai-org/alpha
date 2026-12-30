// Playwright config for scenarios/cross-conversation-isolation.spec.ts against a self-host install, which
// .github/deploy-isolation.sh starts and then runs this against. The scenario suite's own config opens chat as a
// guest and signs in by email code first; an install that requires sign-in refuses the one and mails no code for
// the other. The spec makes its own accounts, so it needs neither.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
	testDir: './scenarios',
	testMatch: /cross-conversation-isolation\.spec\.ts$/,
	workers: 1,
	retries: 0,
	reporter: [['list'], ['json', { outputFile: '../test-results/report.json' }]],
	outputDir: '../test-results/isolation-selfhost',
	use: {
		...devices['Desktop Chrome'],
		baseURL: process.env.SCENARIO_BASE_URL,
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure'
	}
});
