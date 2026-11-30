// e2e-product: @chat
// e2e-area: @settings
// Memory notes. A signed-in person opens Memory from the account menu on the chat's front page, writes
// a note holding a made-up name, and asks for it in a new chat: the answer has to carry the name, and
// the note under it has to name the memory note. Then they change the note, and the next answer
// carries the new name. Then they delete it, and the next answer has no note under it. The names are
// fresh per run, so no earlier run and no model's training can supply them.
//
// @no-replay: the names are new every run, so no recorded answer can match. It runs live on develop
// pushes and nightly, and on a PR through one-spec.yml.
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from './helpers/test';
import { answerShapeEntry, chatPath } from './helpers/chatEntry';
import { accountMenuItem } from './helpers/accountMenu';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

const QUESTION = 'What is my bicycle called? Reply with its name only.';

/** Asks QUESTION in a new chat and returns the finished answer. */
async function askInNewChat(page: Page) {
	await page.goto(answerShapeEntry(), { waitUntil: 'load' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await composer.fill(QUESTION);
	await sendOpensConversation(page);
	const answer = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({ timeout: 150_000 });
	return answer;
}

test(
	'a memory note written in Settings → Memory shapes the next answer, which names it; an edit or delete changes the answer after',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(600_000);
		const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
		await page.addLocatorHandler(welcomeDialog, async () => {
			await startChattingPastWelcome(welcomeDialog);
		});
		await setFlagOverrides(context, baseURL!, { 'memory-notes': true });
		await signInAsFreshUser(page);
		const first = `Velo${randomBytes(3).toString('hex')}`;
		const second = `Rad${randomBytes(3).toString('hex')}`;

		// 1. From the chat's front page, the account menu leads to Memory.
		await page.goto(chatPath('/'), { waitUntil: 'load' });
		await (await accountMenuItem(page, 'Memory', { timeout: 30_000 })).click();
		await expect(page.getByTestId('memory-page'), 'the account menu did not open Memory').toBeVisible({ timeout: 20_000 });
		await expect(page.getByTestId('memory-empty'), 'a fresh account already has notes').toBeVisible();

		// 2. Write the note. "Use in every conversation" is on by default.
		const form = page.getByTestId('memory-new-form');
		await form.getByLabel('Title').fill('My bicycle');
		await form.getByLabel('Note').fill(`My bicycle is called ${first}. It is green.`);
		await expect(form.getByRole('checkbox', { name: 'Use in every conversation' })).toBeChecked();
		await form.getByRole('button', { name: 'Save note' }).click();
		await expect(page.getByTestId('memory-note-title'), 'the saved note is not listed').toHaveText('My bicycle', { timeout: 15_000 });

		// 3. A new chat answers from it, and the note under the answer names it.
		let answer = await askInNewChat(page);
		await expect(answer, 'the answer does not carry the name kept only in the memory note').toContainText(first);
		const note = answer.getByTestId('memory-notes-note');
		await expect(note, 'the answer has no note saying it used memory notes').toBeVisible();
		await expect(note).toContainText('Used your memory notes');
		const whatsThis = note.getByRole('button', { name: /What.s this/ });
		if (await whatsThis.isVisible()) await whatsThis.click();
		await expect(note.getByTestId('memory-notes-note-item'), 'the note does not name the memory note').toContainText('My bicycle');

		// 4. An edit holds on the next turn.
		await page.goto(chatPath('/settings/memory'), { waitUntil: 'load' });
		await page.getByRole('button', { name: 'Edit My bicycle' }).click();
		const editing = page.getByTestId('memory-note').filter({ has: page.getByRole('button', { name: 'Cancel' }) });
		await editing.getByLabel('Note').fill(`My bicycle is called ${second}. It is green.`);
		await editing.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.getByTestId('memory-note'), 'the edit did not save').toContainText(second, { timeout: 15_000 });
		answer = await askInNewChat(page);
		await expect(answer, 'the answer still reads the note as it was before the edit').toContainText(second);
		await expect(answer).not.toContainText(first);

		// 5. A deleted note is gone from the next turn, and so is the note under the answer.
		await page.goto(chatPath('/settings/memory'), { waitUntil: 'load' });
		await page.getByRole('button', { name: 'Delete My bicycle' }).click();
		await expect(page.getByTestId('memory-empty'), 'the note was not deleted').toBeVisible({ timeout: 15_000 });
		answer = await askInNewChat(page);
		await expect(answer.getByTestId('memory-notes-note'), 'an answer after the delete still says it used memory notes').toHaveCount(0);
		await expect(answer, 'the answer after the delete still knows the name').not.toContainText(second);
	}
);
