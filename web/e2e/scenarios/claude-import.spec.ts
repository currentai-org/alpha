// e2e-product: @chat
// e2e-area: @settings
import { test, expect } from './helpers/test';
import { zipSync, strToU8 } from 'fflate';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { chatPath, CONVERSATION_URL } from './helpers/chatEntry';
import { accountMenuItem } from './helpers/accountMenu';
import { startChattingPastWelcome } from './helpers/welcome';
import {
	claudeFixture,
	CLAUDE_FIXTURE_TITLES
} from '../../src/lib/chat/shared/openWebUiImport/claudeFixture';

// A person moving from Claude.ai brings their history: from the chat's front page the account menu
// leads to Account, where the Claude export ZIP is uploaded, and its conversations appear in the
// sidebar with a retry's two answers kept as two versions of the same reply.

const ROW_INPUT = 'Upload a Claude export to bring its conversations into Alpha';

test(
	'the Claude import row is absent and its route 404s while the claude-import flag is off',
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ page, context, baseURL }) => {
		await setFlagOverrides(context, baseURL!, { 'claude-import': false });
		await signInAsFreshUser(page);

		const res = await page.request.post(chatPath('/api/v2/import/claude'), {
			data: claudeFixture()
		});
		expect(res.status()).toBe(404);
		await page.goto(chatPath('/settings/account'), { waitUntil: 'commit' });
		await expect(
			page.getByRole('link', {
				name: 'Download a ZIP of your conversations, files, and where each answer came from'
			}),
			'the ZIP row is on, so the page has finished rendering the data section'
		).toBeVisible({ timeout: 15_000 });
		await expect(page.getByLabel(ROW_INPUT)).toHaveCount(0);
	}
);

test(
	'a Claude export uploaded from the account page lands in the sidebar with its branches',
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(180_000);
		await setFlagOverrides(context, baseURL!, { 'claude-import': true });
		await signInAsFreshUser(page);
		const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
		await page.addLocatorHandler(welcomeDialog, async () => {
			await startChattingPastWelcome(welcomeDialog);
		});

		// No typed URL past the front page: the account menu leads to Account.
		await page.goto(chatPath('/'), { waitUntil: 'load' });
		await (await accountMenuItem(page, 'Account', { timeout: 30_000 })).click();
		const row = page.getByTestId('claude-import-row');
		await expect(row, 'claude-import is forced on, so the row must be offered').toBeVisible({
			timeout: 20_000
		});
		await expect(row).toContainText('Bring your conversations from Claude');

		const zip = zipSync({
			'conversations.json': strToU8(JSON.stringify(claudeFixture())),
			'users.json': strToU8('[]')
		});
		await page.getByLabel(ROW_INPUT).setInputFiles({
			name: 'data-2026-06-01-batch-0000.zip',
			mimeType: 'application/zip',
			buffer: Buffer.from(zip)
		});
		const status = page.getByTestId('claude-import-status');
		await expect(status, 'the upload never reported its result').toContainText(
			'2 conversations added, 0 updated, 0 already here.',
			{ timeout: 60_000 }
		);

		// Settings has its own navigation; "Back to app" returns to the chat, whose sidebar lists both
		// conversations. The branched one opens on one answer and offers the other.
		await page.getByRole('link', { name: 'Back to app' }).click();
		await expect(page.getByRole('link', { name: CLAUDE_FIXTURE_TITLES.flat })).toBeVisible({
			timeout: 20_000
		});
		await page.getByRole('link', { name: CLAUDE_FIXTURE_TITLES.branched }).click();
		await page.waitForURL(CONVERSATION_URL, { timeout: 30_000 });
		const lettuce = page.getByText('Lettuce, spinach and chard do well.');
		const kale = page.getByText('Leafy greens: kale, rocket and peas.');
		await expect(lettuce.or(kale).first()).toBeVisible({ timeout: 20_000 });
		const onLettuce = await lettuce.isVisible();
		await page
			.getByRole('button', { name: onLettuce ? 'Next version' : 'Previous version' })
			.first()
			.click();
		await expect(
			onLettuce ? kale : lettuce,
			'the other answer is a second version of the reply'
		).toBeVisible();
		await expect(onLettuce ? lettuce : kale).toHaveCount(0);
		if (onLettuce) {
			await expect(page.getByText('About 45 centimetres apart.')).toBeVisible();
		}

		// A second upload of the same export duplicates nothing.
		await (await accountMenuItem(page, 'Account', { timeout: 30_000 })).click();
		await page.getByLabel(ROW_INPUT).setInputFiles({
			name: 'data-2026-06-01-batch-0000.zip',
			mimeType: 'application/zip',
			buffer: Buffer.from(zip)
		});
		await expect(page.getByTestId('claude-import-status')).toContainText(
			'0 conversations added, 0 updated, 2 already here.',
			{ timeout: 60_000 }
		);
	}
);
