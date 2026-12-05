// e2e-product: @chat
// e2e-area: @agent
// On the hosted develop stack, a signed-in person asks for a long task, allows it on the card, and closes
// the tab while it runs. The worker finishes it with no tab open, and when the person comes back to `/` and
// opens the conversation from the rail, the task's answer is there. The self-host stack has the same walk
// against aimock (e2e/selfhost-longtask.spec.ts); this one drives a live model and the hosted worker.
// The command sleeps 60 s before it prints a hash of a salt made up for this run, so the tab is closed well
// before the task can end. The first turn's reply may echo the command, salt included, but only a turn that
// ran it can quote the hash.
// The task's state comes from the conversation's own background-tasks endpoint, which the notice above the
// composer reads, because a hosted run has no database of its own to read.
//
// @no-replay: the answer depends on a live model, a live sandbox and the hosted worker. Preview-only:
// production refuses the flag override.
import { createHash, randomBytes } from 'node:crypto';
import { test, expect, type Page } from './helpers/test';
import { LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated } from './helpers/composer';
import { pinnedChatEntry } from './helpers/servedModel';
import { startChattingPastWelcome } from './helpers/welcome';

const SALT = `longtask-${randomBytes(4).toString('hex')}`;
// What `echo SALT | sha256sum | cut -c1-12` prints: echo adds the newline.
const HASH12 = createHash('sha256').update(`${SALT}\n`).digest('hex').slice(0, 12);

const PROMPT = [
	'Start this as a background task with run_in_background, not in this turn: use run_command in the sandbox to run',
	'`sleep 60; echo ' + SALT + ' | sha256sum | cut -c1-12`',
	'and then tell me the line it printed.'
].join(' ');

async function addWelcomeHandler(page: Page): Promise<void> {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
}

type Task = { state: string; createdAt: string };

test(
	'a long task started in chat finishes on the worker after the tab is closed, and the reopened conversation shows its answer',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(480_000);
		await addWelcomeHandler(page);
		// The sandbox and long tasks are for signed-in accounts.
		await signInAsFreshUser(page);
		await setFlagOverrides(context, baseURL!, { 'one-chat-sandbox': true });
		await page.goto(pinnedChatEntry(LARGE4_MODEL), { waitUntil: 'commit' });
		await composerHydrated(page);
		const composer = page.getByLabel('Message AI Potluck');
		await composer.click({ timeout: 30_000 });
		await composer.fill(PROMPT);
		await composer.press('Enter');
		await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
		const conversationPath = new URL(page.url()).pathname;
		const conversationId = conversationPath.split('/').pop()!;

		// The model asks to run the task in the background; the person allows it on the card.
		await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 120_000 });
		await expect(
			page.getByTestId('background-task-notice'),
			'the conversation shows the task above the composer'
		).toBeVisible({ timeout: 90_000 });

		const newestState = async (): Promise<string> => {
			const res = await context.request.get(`${conversationPath}/background-tasks`);
			if (!res.ok()) return `http ${res.status()}`;
			const { tasks } = (await res.json()) as { tasks: Task[] };
			const newest = [...tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
			return newest?.state ?? 'none';
		};

		// The tab closes while the task is still on its way, so whatever finishes it is not this page.
		await expect.poll(newestState, { timeout: 30_000 }).toMatch(/^(queued|running)$/);
		const stateAtClose = await newestState();
		await page.close();
		expect(stateAtClose, 'the task had not finished when the tab closed').toMatch(
			/^(queued|running)$/
		);

		await expect
			.poll(newestState, {
				timeout: 300_000,
				intervals: [5_000],
				message: 'the worker finishes the task with no tab open'
			})
			.toBe('done');

		// Coming back: from `/`, through the rail, as a person would.
		const again = await context.newPage();
		await addWelcomeHandler(again);
		await again.goto('/', { waitUntil: 'load' });
		const row = again.locator(`a[href$="/conversation/${conversationId}"]:visible`).first();
		await expect(row, 'the conversation is in the rail').toBeVisible({ timeout: 30_000 });
		await row.click();
		await again.waitForURL(new RegExp(`/conversation/${conversationId}$`), { timeout: 30_000 });
		await expect(
			again.locator('[data-message-role="assistant"]').getByText(HASH12).first(),
			"the task's answer quotes the hash its command printed"
		).toBeVisible({ timeout: 30_000 });
		await expect(
			again.getByTestId('background-task-notice'),
			'a finished task leaves no notice above the composer'
		).toHaveCount(0);
	}
);
