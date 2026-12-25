// A self-host names a model for one language (`roles.languages` in its models file) and Auto follows it.
// Run by `.github/deploy-two-providers.sh browser` on deploy/compose.yaml, whose models file offers one model
// from each of two mock providers and sends Yoruba to the second. Each mock answers with its own sentence, so
// the answer on screen says which provider wrote it.
import { test, expect, type Page } from '@playwright/test';
import { dismissWelcome } from './selfhost-stack';
import { turnDone } from './scenarios/helpers/turn';

// A new device is on Auto, so nothing here touches the model menu.
const YORUBA = 'Báwo ni mo ṣe lè se ọbẹ̀ ẹ̀fọ́ rírò fún ìdílé mi?';
const ENGLISH = 'How do I make a vegetable stew for my family?';
const DEFAULT_ANSWER = 'comes from the mock model';
const YORUBA_ANSWER = 'comes from the second provider';

async function newChat(page: Page) {
	await dismissWelcome(page);
	await page.goto('/', { waitUntil: 'commit' });
	await page.getByLabel('Message AI Potluck').click({ timeout: 60_000 });
}

/** Sends `text` and returns the finished answer, the `turn`th of the chat. */
async function ask(page: Page, text: string, turn = 0) {
	const composer = page.getByLabel('Message AI Potluck');
	await composer.fill(text);
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
	const reply = page.locator('[data-message-role="assistant"]').nth(turn);
	await expect(turnDone(reply), `"${text}" never finished`).toBeVisible({ timeout: 120_000 });
	return reply;
}

test('a Yoruba message goes to the model the operator named for Yoruba', async ({ page }) => {
	await newChat(page);
	await expect(await ask(page, YORUBA)).toContainText(YORUBA_ANSWER);
});

test('an English message goes to the default model', async ({ page }) => {
	await newChat(page);
	await expect(await ask(page, ENGLISH)).toContainText(DEFAULT_ANSWER);
});

test('a chat that began in English moves to the Yoruba model when the person writes in Yoruba', async ({
	page
}) => {
	await newChat(page);
	await expect(await ask(page, ENGLISH)).toContainText(DEFAULT_ANSWER);
	await expect(await ask(page, YORUBA, 1)).toContainText(YORUBA_ANSWER);
});
