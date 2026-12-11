// Playwright config for e2e/deploy-two-providers.spec.ts, kept apart from the scenario suite like
// deploy-operator-mcp.config.ts: the suite's testDir is ./scenarios, so no PR check, gallery run or persona run
// collects this spec. `.github/deploy-two-providers.sh browser` brings deploy/compose.yaml up and runs it.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /deploy-two-providers\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 300_000,
	reporter: [['list']],
	outputDir: '../test-results/deploy-two-providers',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
