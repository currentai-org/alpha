// On the deploy stack with the agent profile and the worker, a signed-in person asks for a long task in a
// chat, allows it on the card, and closes the tab while it runs. The worker finishes it with no tab open,
// and when the person comes back to `/` and opens the conversation from the rail, the task's answer is there.
// aimock stands in for the model (.github/deploy-aimock.compose.yaml): its LONGTASK-BROWSER fixtures call
// run_in_background, and hold the task's own turn for 20 s so the tab is closed before the task ends.
//
// Run by .github/deploy-agent-smoke.sh once its own long tasks pass, against the stack it brought up:
//   cd web && SELFHOST_DIR=../deploy SELFHOST_COMPOSE_PROFILE= pnpm exec playwright test \
//     --config=e2e/selfhost-longtask.config.ts
// Environment: SELFHOST_BASE_URL (default http://localhost:3000) and selfhost-stack.ts's.
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { dismissWelcome, psql } from './selfhost-stack';

const base = (process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');

/** The newest background task's state in the conversation, read from the stack's database. */
const taskState = (conversationId: string) =>
	psql(
		'alpha',
		`select state from background_tasks where conversation_id = '${conversationId}' order by created_at desc limit 1;`
	).trim();

test('a long task started in chat finishes after the tab is closed, and reopening the conversation shows its result', async ({
	browser
}) => {
	const context = await browser.newContext({
		baseURL: base,
		viewport: { width: 1280, height: 900 }
	});
	try {
		// The deploy stack signs people up with an email and a password, as the smoke before this does.
		const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
			headers: { 'Content-Type': 'application/json', Origin: base },
			data: {
				email: `longtask-${randomUUID()}@example.org`,
				password: 'deploy-longtask-password',
				name: ''
			}
		});
		expect(signedUp.status(), 'sign-up answers 200').toBe(200);

		const page = await context.newPage();
		await dismissWelcome(page);
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const composer = page.getByRole('textbox', { name: /^Message/ }).first();
		await composer.click({ timeout: 60_000 });
		await composer.fill('LONGTASK-BROWSER: build the shapes package');
		await composer.press('Enter');
		await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
		const conversationId = new URL(page.url()).pathname.split('/').pop()!;

		// The model asks to run the task in the background; the person allows it on the card.
		await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 90_000 });
		await expect(
			page.getByText('It is queued and runs as the next turn of this conversation'),
			"the turn that queued the task ends with the model's reply"
		).toBeVisible({ timeout: 60_000 });
		await expect(
			page.getByTestId('background-task-notice'),
			'the conversation shows the task above the composer'
		).toBeVisible({ timeout: 30_000 });

		// The tab closes while the task is still on its way, so whatever finishes it is not this page.
		await expect
			.poll(() => taskState(conversationId), { timeout: 30_000 })
			.toMatch(/^(queued|running)$/);
		const stateAtClose = taskState(conversationId);
		await page.close();
		expect(stateAtClose, 'the task had not finished when the tab closed').toMatch(
			/^(queued|running)$/
		);

		await expect
			.poll(() => taskState(conversationId), {
				timeout: 180_000,
				intervals: [2_000],
				message: 'the worker finishes the task with no tab open'
			})
			.toBe('done');

		// Coming back: from `/`, through the rail, as a person would.
		const again = await context.newPage();
		await dismissWelcome(again);
		await again.goto('/', { waitUntil: 'load' });
		const row = again.locator(`a[href$="/conversation/${conversationId}"]:visible`).first();
		await expect(row, 'the conversation is in the rail').toBeVisible({ timeout: 30_000 });
		await row.click();
		await again.waitForURL(new RegExp(`/conversation/${conversationId}$`), { timeout: 30_000 });
		await expect(
			again.getByText('The browser long task finished on the worker.'),
			"the task's answer shows in the reopened conversation"
		).toBeVisible({ timeout: 30_000 });
		await expect(
			again.getByTestId('background-task-notice'),
			'a finished task leaves no notice above the composer'
		).toHaveCount(0);
	} finally {
		await context.close();
	}
});
