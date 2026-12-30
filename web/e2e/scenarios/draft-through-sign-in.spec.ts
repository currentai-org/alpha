// e2e-product: @chat
// e2e-area: @composer @auth
import { test, expect, type Page } from './helpers/test';
import { accountMenuItem } from './helpers/accountMenu';
import { chatEntry, chatPath } from './helpers/chatEntry';
import { composerHydrated } from './helpers/composer';
import { plusButton } from './helpers/composerMenu';
import { setFlagOverrides } from './helpers/flagOverride';
import { freshTestEmail, signInWithEmailOtp } from './helpers/signIn';
import { startChattingPastWelcome } from './helpers/welcome';

// A guest who types a question and then goes to sign in, to attach a file or for any other reason,
// comes back to the same question (utils/signInDraft.ts). passkey-sign-in.spec.ts and
// mock-oidc-sign-in.spec.ts check the same for a passkey and for a provider that redirects.

const DATABASE_URL = process.env.SCENARIO_DATABASE_URL;
const QUESTION = 'Which Saturdays are still free in the bakery rota I will attach?';

test.beforeEach(async ({ context, baseURL }) => {
	await setFlagOverrides(context, baseURL!, {
		accounts: true,
		multimodal: true,
		'document-attachments': true
	});
});

const composerOf = (page: Page) => page.getByLabel('Message AI Potluck');

async function openAsGuest(page: Page) {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
	await page.goto(chatEntry(), { waitUntil: 'load' });
	await composerHydrated(page);
	await composerOf(page).click({ timeout: 30_000 });
}

/** Pastes as the browser would, through the composer's own paste handler. */
async function paste(page: Page, text: string) {
	await composerOf(page).evaluate((el, pasted) => {
		const data = new DataTransfer();
		data.setData('text/plain', pasted);
		el.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
		);
	}, text);
}

async function toSignInThroughAttachFiles(page: Page) {
	await plusButton(page).click();
	await page.getByRole('menuitem', { name: /^Attach files/ }).click({ timeout: 10_000 });
	await expect(page).toHaveURL(/\/login\?next=/, { timeout: 15_000 });
}

test(
	'a guest who types a question, chooses Attach files and signs in finds the question, its link and its long paste in the composer',
	{ tag: ['@A6', '@mock-model'] },
	async ({ page }) => {
		test.setTimeout(120_000);
		await openAsGuest(page);
		await composerOf(page).fill(`${QUESTION} `);
		await paste(page, 'https://example.org/rota');
		await paste(page, 'Saturday: bake the bread. '.repeat(200));
		await expect(page.getByText('Pasted Content').first()).toBeVisible({ timeout: 10_000 });

		await toSignInThroughAttachFiles(page);
		await signInWithEmailOtp(page, DATABASE_URL!, freshTestEmail(), {
			fromHere: true,
			landsOn: new RegExp(`//[^/]+${chatEntry()}/?(\\?|$)`),
			skipPendingLabelCheck: true
		});

		await expect(
			composerOf(page),
			'the question typed before signing in is gone from the composer'
		).toHaveValue(new RegExp(QUESTION.replace('?', '\\?')), { timeout: 30_000 });
		await expect(
			page.getByText('Pasted Content').first(),
			'the long paste made before signing in is gone'
		).toBeVisible({ timeout: 10_000 });
		await composerOf(page).press('Enter');
		await expect(
			page.locator('[data-message-type="user"]').first(),
			'the pasted link was not sent whole after signing in'
		).toContainText('https://example.org/rota', { timeout: 30_000 });
	}
);

test(
	'a guest who opens Log in and closes it again finds their question, and one typed in a temporary chat is not kept',
	{ tag: ['@A6', '@mock-model'] },
	async ({ page }) => {
		test.setTimeout(90_000);
		await openAsGuest(page);
		await composerOf(page).fill(QUESTION);
		await (await accountMenuItem(page, 'Log in', { timeout: 20_000 })).click();
		await page.getByRole('link', { name: 'Close sign in' }).click({ timeout: 15_000 });
		await expect(composerOf(page), 'closing sign-in did not bring the question back').toHaveValue(
			QUESTION,
			{ timeout: 15_000 }
		);

		await page.getByTestId('temporary-chat-toggle').click();
		await (await accountMenuItem(page, 'Log in', { timeout: 20_000 })).click();
		await page.getByRole('link', { name: 'Close sign in' }).click({ timeout: 15_000 });
		await composerHydrated(page);
		await expect(
			composerOf(page),
			'text typed in a temporary chat was kept through sign-in'
		).toHaveValue('');
	}
);

test(
	'a question left behind at sign-in is gone once that person logs out, so the next person never sees it',
	{ tag: ['@A6', '@mock-model'] },
	async ({ page }) => {
		test.setTimeout(120_000);
		await openAsGuest(page);
		await composerOf(page).fill(QUESTION);
		await toSignInThroughAttachFiles(page);
		// Signed in to another page, so nothing has put the question back yet.
		await page.goto(chatPath('/login?next=%2Fsettings%2Faccount'), { waitUntil: 'load' });
		await signInWithEmailOtp(page, DATABASE_URL!, freshTestEmail(), {
			fromHere: true,
			landsOn: /\/settings\/account/,
			skipPendingLabelCheck: true
		});
		const kept = () => page.evaluate(() => sessionStorage.getItem('signInDraft'));
		expect(await kept(), 'the question was not waiting, so this test shows nothing').toContain(
			QUESTION
		);

		await (await accountMenuItem(page, 'Log out', { timeout: 20_000 })).click();
		await page.waitForURL(new RegExp(`//[^/]+${chatEntry()}/?(\\?|$)`), { timeout: 15_000 });
		await composerHydrated(page);
		await expect(
			composerOf(page),
			'the question of the person who logged out showed for the next one'
		).toHaveValue('');
		expect(await kept(), 'the question was still stored after Log out').toBeNull();
	}
);
