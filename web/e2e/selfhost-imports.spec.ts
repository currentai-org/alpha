// On the composed self-host stack with selfhost/.env written from .env.example, a signed-in person goes
// from the chat's account menu to Account, uploads a ChatGPT or a Claude export, and finds its
// conversations in the sidebar. No flag is forced: both imports are on by the self-host default.
// The scenario specs (chatgpt-import.spec.ts, claude-import.spec.ts) cover branches, removals and repeats.
//
//   cd web && pnpm exec playwright test --config=e2e/selfhost-imports.config.ts
// Run by selfhost.yml's files-selfhost job. Environment: selfhost-stack.ts's, and SELFHOST_BASE_URL.
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { dismissWelcome, signInByEmailCode } from './selfhost-stack';
import { accountMenuItem } from './scenarios/helpers/accountMenu';
import {
	chatgptFixture,
	CHATGPT_FIXTURE_TITLES
} from '../src/lib/chat/shared/openWebUiImport/chatgptFixture';
import {
	claudeFixture,
	CLAUDE_FIXTURE_TITLES
} from '../src/lib/chat/shared/openWebUiImport/claudeFixture';

const base = (process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');

const SOURCES = [
	{
		name: 'ChatGPT',
		testId: 'chatgpt-import',
		input: 'Upload a ChatGPT export to choose which conversations to bring into Alpha',
		files: { 'conversations.json': chatgptFixture(), 'user.json': {} },
		// The ChatGPT row lists the conversations first and sends them on this button.
		confirm: 'Bring in 3 conversations',
		added: 3,
		titles: Object.values(CHATGPT_FIXTURE_TITLES)
	},
	{
		name: 'Claude',
		testId: 'claude-import',
		input: 'Upload a Claude export to bring its conversations into Alpha',
		files: { 'conversations.json': claudeFixture(), 'users.json': [] },
		confirm: undefined,
		added: 2,
		titles: Object.values(CLAUDE_FIXTURE_TITLES)
	}
];

for (const source of SOURCES) {
	test(`a signed-in person on a self-host with no flag set brings a ${source.name} export into the sidebar`, async ({
		page
	}) => {
		const email = `selfhost-${source.testId}-${randomUUID()}@example.org`;
		await signInByEmailCode(page.request, base, email);
		await dismissWelcome(page);

		await page.goto('/', { waitUntil: 'load' });
		await (await accountMenuItem(page, 'Account', { timeout: 60_000 })).click();
		const row = page.getByTestId(`${source.testId}-row`);
		await expect(row, `the account page offers the ${source.name} import`).toBeVisible({
			timeout: 30_000
		});

		const entries = Object.entries(source.files).map(([file, body]) => [
			file,
			strToU8(JSON.stringify(body))
		]);
		await page.getByLabel(source.input).setInputFiles({
			name: 'export.zip',
			mimeType: 'application/zip',
			buffer: Buffer.from(zipSync(Object.fromEntries(entries)))
		});
		if (source.confirm) await row.getByRole('button', { name: source.confirm }).click();
		await expect(page.getByTestId(`${source.testId}-status`)).toContainText(
			`${source.added} conversations added, 0 updated, 0 already here.`,
			{ timeout: 60_000 }
		);

		await page.getByRole('link', { name: 'Back to app' }).click();
		for (const title of source.titles)
			await expect(page.getByRole('link', { name: title })).toBeVisible({ timeout: 30_000 });
		console.log(
			`SELFHOST IMPORT PASS ${source.name}: ${source.added} conversations in the sidebar`
		);
	});
}
