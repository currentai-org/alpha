// e2e-product: @chat
// e2e-area: @settings
// Memory notes. A signed-in person opens Memory from the account menu on the chat's front page and
// writes a note. The next answer has a note under it naming the memory note. An edit shows in the
// answer after it, and once the memory note is deleted, answers carry no such note.
//
// The first test runs on every pull request against the mock model, where the app starts as a self-host
// with no PostHog, so `memory-notes` is on by its self-host default: the same path a new self-hoster
// gets. The note under the answer is our code's, so it needs no real model. The second test asks a real
// model for a made-up name kept only in a note; it runs where a live model does.
import { randomBytes } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './helpers/test';
import { answerShapeEntry, chatEntry, chatPath } from './helpers/chatEntry';
import { accountMenuItem } from './helpers/accountMenu';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

const QUESTION = 'What is my bicycle called? Reply with its name only.';

function skipWelcome(page: Page) {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	return page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
}

/** Asks QUESTION in a new chat opened at `entry` and returns the finished answer. */
async function askInNewChat(page: Page, entry: string): Promise<Locator> {
	await page.goto(entry, { waitUntil: 'load' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await composer.fill(QUESTION);
	await sendOpensConversation(page);
	const answer = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({
		timeout: 150_000
	});
	return answer;
}

/** From the chat's front page, the account menu leads to Memory, where the note is written. */
async function writeNoteFromFrontPage(page: Page, title: string, body: string) {
	await page.goto(chatPath('/'), { waitUntil: 'load' });
	await (await accountMenuItem(page, 'Memory', { timeout: 30_000 })).click();
	await expect(page.getByTestId('memory-page'), 'the account menu did not open Memory').toBeVisible(
		{ timeout: 20_000 }
	);
	await expect(page.getByTestId('memory-empty'), 'a fresh account already has notes').toBeVisible();
	const form = page.getByTestId('memory-new-form');
	await form.getByLabel('Title').fill(title);
	await form.getByLabel('Note').fill(body);
	await expect(
		form.getByRole('checkbox', { name: 'Use in every conversation' }),
		'a new note is not used everywhere by default'
	).toBeChecked();
	await form.getByRole('button', { name: 'Save note' }).click();
	await expect(page.getByTestId('memory-note-title'), 'the saved note is not listed').toHaveText(
		title,
		{ timeout: 15_000 }
	);
}

async function editNote(page: Page, title: string, changes: { title?: string; body?: string }) {
	await page.goto(chatPath('/settings/memory'), { waitUntil: 'load' });
	await page.getByRole('button', { name: `Edit ${title}` }).click();
	const editing = page
		.getByTestId('memory-note')
		.filter({ has: page.getByRole('button', { name: 'Cancel' }) });
	if (changes.title) await editing.getByLabel('Title').fill(changes.title);
	if (changes.body) await editing.getByLabel('Note').fill(changes.body);
	await editing.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('memory-note-title'), 'the edit did not save').toHaveText(
		changes.title ?? title,
		{ timeout: 15_000 }
	);
}

async function deleteNote(page: Page, title: string) {
	await page.goto(chatPath('/settings/memory'), { waitUntil: 'load' });
	await page.getByRole('button', { name: `Delete ${title}` }).click();
	await expect(page.getByTestId('memory-empty'), 'the note was not deleted').toBeVisible({
		timeout: 15_000
	});
}

/** The note under an answer naming the memory notes it used, opened if it starts folded. */
async function memoryNote(answer: Locator): Promise<Locator> {
	const note = answer.getByTestId('memory-notes-note');
	await expect(note, 'the answer has no note saying it used memory notes').toBeVisible();
	await expect(note).toContainText('Used your memory notes');
	const whatsThis = note.getByRole('button', { name: /What.s this/ });
	if (await whatsThis.isVisible()) await whatsThis.click();
	return note;
}

test(
	'a memory note written from the account menu is named under the next answer, renamed after an edit, and gone after a delete',
	{ tag: ['@root', '@mock-model'] },
	async ({ page }) => {
		test.setTimeout(300_000);
		await skipWelcome(page);
		await signInAsFreshUser(page);

		await writeNoteFromFrontPage(page, 'My bicycle', 'My bicycle is called Velo. It is green.');
		let answer = await askInNewChat(page, chatEntry());
		await expect(
			(await memoryNote(answer)).getByTestId('memory-notes-note-item'),
			'the note does not name the memory note'
		).toContainText('My bicycle');

		await editNote(page, 'My bicycle', { title: 'My green bicycle' });
		answer = await askInNewChat(page, chatEntry());
		await expect(
			(await memoryNote(answer)).getByTestId('memory-notes-note-item'),
			'the next answer names the note as it was before the edit'
		).toContainText('My green bicycle');

		await deleteNote(page, 'My green bicycle');
		answer = await askInNewChat(page, chatEntry());
		await expect(
			answer.getByTestId('memory-notes-note'),
			'an answer after the delete still says it used memory notes'
		).toHaveCount(0);
	}
);

test(
	'a real model answers from a memory note, and from the edited note after an edit',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(600_000);
		await skipWelcome(page);
		await setFlagOverrides(context, baseURL!, { 'memory-notes': true });
		await signInAsFreshUser(page);
		// Fresh per run, so no earlier run and no model's training can supply them.
		const first = `Velo${randomBytes(3).toString('hex')}`;
		const second = `Rad${randomBytes(3).toString('hex')}`;

		await writeNoteFromFrontPage(page, 'My bicycle', `My bicycle is called ${first}. It is green.`);
		let answer = await askInNewChat(page, answerShapeEntry());
		await expect(
			answer,
			'the answer does not carry the name kept only in the memory note'
		).toContainText(first);

		await editNote(page, 'My bicycle', { body: `My bicycle is called ${second}. It is green.` });
		answer = await askInNewChat(page, answerShapeEntry());
		await expect(answer, 'the answer still reads the note as it was before the edit').toContainText(
			second
		);
		await expect(answer).not.toContainText(first);

		await deleteNote(page, 'My bicycle');
		answer = await askInNewChat(page, answerShapeEntry());
		await expect(answer, 'the answer after the delete still knows the name').not.toContainText(
			second
		);
	}
);
