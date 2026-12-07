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
	chatgptFixture,
	CHATGPT_FIXTURE_TITLES,
	FIXTURE_DETAIL
} from '../../src/lib/chat/shared/openWebUiImport/chatgptFixture';

// A person moving from ChatGPT brings their history on their own terms: from the chat's front page the
// account menu leads to Account, where the ChatGPT export ZIP is opened, one conversation is unticked, a
// name is marked for removal, and the rest appear in the sidebar with an edited question kept as two
// versions and the name gone.

const ROW_INPUT = 'Upload a ChatGPT export to choose which conversations to bring into Alpha';

test(
	'the ChatGPT import row is absent and its route 404s while the chatgpt-import flag is off',
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ page, context, baseURL }) => {
		await setFlagOverrides(context, baseURL!, { 'chatgpt-import': false });
		await signInAsFreshUser(page);

		const res = await page.request.post(chatPath('/api/v2/import/chatgpt'), {
			data: chatgptFixture()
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
	'a ChatGPT export brings only the ticked conversations, with branches kept and a removed detail gone',
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(180_000);
		await setFlagOverrides(context, baseURL!, { 'chatgpt-import': true });
		await signInAsFreshUser(page);
		const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
		await page.addLocatorHandler(welcomeDialog, async () => {
			await startChattingPastWelcome(welcomeDialog);
		});

		// No typed URL past the front page: the account menu leads to Account.
		await page.goto(chatPath('/'), { waitUntil: 'load' });
		await (await accountMenuItem(page, 'Account', { timeout: 30_000 })).click();
		const row = page.getByTestId('chatgpt-import-row');
		await expect(row, 'chatgpt-import is forced on, so the row must be offered').toBeVisible({
			timeout: 20_000
		});
		await expect(row).toContainText('Bring your conversations from ChatGPT');

		const zip = zipSync({
			'conversations.json': strToU8(JSON.stringify(chatgptFixture())),
			'user.json': strToU8('{}')
		});
		await page.getByLabel(ROW_INPUT).setInputFiles({
			name: 'chatgpt-export.zip',
			mimeType: 'application/zip',
			buffer: Buffer.from(zip)
		});

		// The empty conversation is not offered; the three with words are, all ticked.
		const status = page.getByTestId('chatgpt-import-status');
		await expect(status).toContainText('3 conversations in this export', { timeout: 20_000 });
		const untick = page.getByRole('checkbox', {
			name: `Bring in ${CHATGPT_FIXTURE_TITLES.unticked}`
		});
		await expect(untick).toBeChecked();
		await untick.click();
		await expect(untick).not.toBeChecked();

		await row.getByLabel('Remove a detail').fill(FIXTURE_DETAIL);
		await row.getByRole('button', { name: 'Remove', exact: true }).click();
		await expect(
			page.getByTestId('chatgpt-import-details'),
			'the detail is listed with how often it appears before anything is sent'
		).toContainText(`${FIXTURE_DETAIL} · 2 found`);

		await row.getByRole('button', { name: 'Bring in 2 conversations' }).click();
		await expect(status, 'the upload never reported its result').toContainText(
			'2 conversations added, 0 updated, 0 already here.',
			{ timeout: 60_000 }
		);

		// Settings has its own navigation; "Back to app" returns to the chat, whose sidebar lists the two
		// ticked conversations and not the unticked one.
		await page.getByRole('link', { name: 'Back to app' }).click();
		await expect(page.getByRole('link', { name: CHATGPT_FIXTURE_TITLES.flat })).toBeVisible({
			timeout: 20_000
		});
		await expect(page.getByRole('link', { name: CHATGPT_FIXTURE_TITLES.unticked })).toHaveCount(0);

		// The branched conversation opens on the edited question, offers the first one as another version,
		// and names nobody.
		await page.getByRole('link', { name: CHATGPT_FIXTURE_TITLES.branched }).click();
		await page.waitForURL(CONVERSATION_URL, { timeout: 30_000 });
		const porto = page.getByText('Plan three days in Porto for me and [removed] instead.');
		const lisbon = page.getByText('Plan three days in Lisbon for me and [removed].');
		await expect(porto.or(lisbon).first()).toBeVisible({ timeout: 20_000 });
		const onPorto = await porto.isVisible();
		await expect(page.getByText(FIXTURE_DETAIL)).toHaveCount(0);
		await page
			.getByRole('button', { name: onPorto ? 'Previous version' : 'Next version' })
			.first()
			.click();
		await expect(onPorto ? lisbon : porto, 'the other question is a second version').toBeVisible();
		await expect(page.getByText(FIXTURE_DETAIL)).toHaveCount(0);
	}
);
