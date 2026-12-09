// e2e-product: @chat
// e2e-area: @settings
// Usage per model. A signed-in member sends a message, then opens Settings → Data & privacy from the
// account menu and finds the answer counted against the model that wrote it, with the token counts the
// provider reported for it.
//
// The mock model reports fixed counts for this message (e2e/mock-model/fixtures.json sets the usage
// chunk), so the row shows the provider's own numbers, not an estimate from the text's length.
import { test, expect } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

const MESSAGE = 'Plan a Tern-usage-41c8 picnic for six';

test(
	'a member sees each answer counted under its model in Settings, with the tokens its provider reported',
	{ tag: ['@mock-model'] },
	async ({ page }) => {
		test.setTimeout(240_000);
		const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
		await page.addLocatorHandler(welcomeDialog, async () => {
			await startChattingPastWelcome(welcomeDialog);
		});
		await signInAsFreshUser(page);

		await page.goto(chatEntry(), { waitUntil: 'load' });
		await composerHydrated(page);
		const composer = page.getByLabel('Message AI Potluck');
		await composer.click({ timeout: 30_000 });
		await composer.fill(MESSAGE);
		await sendOpensConversation(page);
		const answer = page.locator('[data-message-role="assistant"]').last();
		await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({
			timeout: 150_000
		});

		// Settings lives in the account menu at the foot of the sidebar.
		await expect(async () => {
			const settingsItem = page.getByRole('menuitem', { name: 'Settings' });
			if (!(await settingsItem.isVisible())) {
				await page.locator('[data-account-trigger]:visible').first().click({ timeout: 3_000 });
			}
			await settingsItem.click({ timeout: 3_000 });
		}).toPass({ timeout: 20_000 });
		await page.getByRole('link', { name: 'Data & privacy' }).first().click();

		const panel = page.locator('[data-usage-by-model]');
		await expect(
			panel.getByRole('heading', { name: /Answers by model, last 30 days/ })
		).toBeVisible({
			timeout: 30_000
		});
		const rows = panel.locator('tbody tr');
		await expect(rows, 'one answer from one model should make one row').toHaveCount(1);
		await expect(
			rows.first().locator('td'),
			'the row does not carry the answer count and the tokens the provider reported'
		).toHaveText([/\S/, '1', '4,321', '87']);
	}
);
