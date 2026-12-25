// Playwright config for e2e/selfhost-imports.spec.ts, kept apart from the scenario suite like
// selfhost-files.config.ts: it needs the self-host compose stack running.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /selfhost-imports\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 180_000,
	reporter: [['list']],
	outputDir: '../test-results/selfhost-imports',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
