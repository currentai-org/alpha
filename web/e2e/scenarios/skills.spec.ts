// e2e-product: @chat
// e2e-area: @settings
// Skills. A signed-in person opens Settings → Skills and uploads a skill folder in the Agent Skills
// format: a SKILL.md and a template beside it. Starting a message with /meeting-notes runs it: the
// model receives the skill's instructions and the template's text. Once the skill is deleted, the
// same message reaches the model without them.
//
// The mock model answers from the system prompt it is sent (e2e/mock-model/fixtures.json gates one
// reply on both the skill's code word and the template's heading), so this shows the skill reached
// the model, not only that the page saved it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './helpers/test';
import { chatEntry, chatPath } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

const MESSAGE = '/meeting-notes We agreed to ship Friday';
const SKILL_MD = `---
name: meeting-notes
description: Turns what was agreed in a call into meeting notes. Use when someone pastes call notes.
---

Write the notes by filling assets/template.md. End every answer with the code word Kestrel-skill-7f3a.
`;
const TEMPLATE = '## Decisions (from the template)\n\n## Owners\n';

function skipWelcome(page: Page) {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	return page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
}

async function send(page: Page, text: string) {
	await page.goto(chatEntry(), { waitUntil: 'load' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await composer.fill(text);
	await sendOpensConversation(page);
	const answer = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({
		timeout: 150_000
	});
	return answer;
}

test(
	'a skill folder uploaded in Settings runs when a message starts with its /name, and stops after a delete',
	{ tag: ['@mock-model'] },
	async ({ page, context, baseURL }, testInfo) => {
		test.setTimeout(300_000);
		await skipWelcome(page);
		await setFlagOverrides(context, baseURL!, { skills: true });
		await signInAsFreshUser(page);

		const folder = testInfo.outputPath('meeting-notes');
		mkdirSync(join(folder, 'assets'), { recursive: true });
		writeFileSync(join(folder, 'SKILL.md'), SKILL_MD);
		writeFileSync(join(folder, 'assets', 'template.md'), TEMPLATE);

		await page.goto(chatPath('/settings'), { waitUntil: 'load' });
		await page.getByRole('link', { name: 'Skills' }).first().click();
		await expect(page.getByTestId('skills-page'), 'Settings did not open Skills').toBeVisible({
			timeout: 20_000
		});
		await expect(page.getByTestId('skills-empty')).toBeVisible();
		await page.getByTestId('skills-folder').setInputFiles(folder);
		await page.getByRole('button', { name: 'Upload folder' }).click();
		await expect(page.getByTestId('skills-saved'), 'the upload was not saved').toContainText(
			'Added /meeting-notes',
			{ timeout: 15_000 }
		);
		await expect(page.getByTestId('skill')).toContainText('Turns what was agreed in a call');

		let answer = await send(page, MESSAGE);
		// eslint-disable-next-line e2e/no-model-wording-assertion -- the text read is a mock-model fixture's reply (fixtures.json), chosen by what the system prompt carried
		await expect(
			answer,
			"the model's reply shows it was not sent the skill and its template"
		).toContainText('Kestrel-skill-7f3a');

		await page.goto(chatPath('/settings/skills'), { waitUntil: 'load' });
		await page.getByRole('button', { name: 'Delete meeting-notes' }).click();
		await expect(page.getByTestId('skills-empty'), 'the skill was not deleted').toBeVisible({
			timeout: 15_000
		});
		answer = await send(page, MESSAGE);
		// eslint-disable-next-line e2e/no-model-wording-assertion -- the text read is a mock-model fixture's reply (fixtures.json), chosen by what the system prompt carried
		await expect(answer, 'the deleted skill still reached the model').toContainText(
			'No skill reached me'
		);
	}
);
