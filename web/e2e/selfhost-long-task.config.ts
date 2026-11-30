// Playwright config for e2e/selfhost-long-task.spec.ts, kept apart from the scenario suite like
// selfhost-signin.config.ts. It walks a running self-host release with the worker service and a model that
// calls tools: SELFHOST_BASE_URL names it, and SELFHOST_PSQL reaches its database when it is on another
// host (e2e/selfhost-stack.ts).
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /selfhost-long-task\.spec\.ts$/,
	workers: 1,
	retries: 0,
	timeout: 25 * 60_000,
	reporter: [['list']],
	outputDir: '../test-results/selfhost-long-task',
	use: {
		baseURL: process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000',
		viewport: { width: 1280, height: 900 },
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
