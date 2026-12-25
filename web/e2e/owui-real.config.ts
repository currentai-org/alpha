// Playwright config for e2e/owui-real.spec.ts, kept apart from the scenario suite (whose testDir is
// ./scenarios) because it needs a real Open WebUI beside the app, which only
// selfhost/open-webui-usage/owui-real.sh starts.
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	testMatch: /owui-real\.spec\.ts$/,
	workers: 1,
	retries: 0,
	// Two imports of a small install and three page walks.
	timeout: 300_000,
	reporter: [['list']],
	outputDir: '../test-results/owui-real',
	use: {
		baseURL: process.env.OWUI_BASE_URL ?? 'http://localhost:4173',
		trace: 'retain-on-failure',
		screenshot: 'on'
	}
});
