// e2e-product: @chat
// e2e-area: @agent
// On the hosted develop stack, a signed-in person asks for a long task, allows it on the card, and closes
// the tab while it runs. The worker finishes it with no tab open, and when the person comes back to `/` and
// opens the conversation from the rail, the task's answer is there. The self-host stack has the same walk
// against aimock (e2e/selfhost-longtask.spec.ts); this one drives a live model and the hosted worker.
// The command sleeps 60 s before it prints a modular power of numbers drawn for this run, so the tab is
// closed well before the task can end. The first turn's reply may echo the command, but only a turn that ran
// it can quote the result. Plain arithmetic, so the input screen has nothing to read as fraud.
// The task's state comes from the conversation's own background-tasks endpoint, which the notice above the
// composer reads, because a hosted run has no database of its own to read.
// The second test attaches a CSV in one turn and asks a long task in the next to total it, so the worker has
// to open a sealed attachment from earlier in the chat with the custodial key, which the web never hands it.
//
// @no-replay: the answer depends on a live model, a live sandbox and the hosted worker. Preview-only:
// production refuses the flag override.
import { randomInt } from 'node:crypto';
import type { APIRequestContext, BrowserContext } from '@playwright/test';
import { test, expect, type Page } from './helpers/test';
import { LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated } from './helpers/composer';
import { pinnedChatEntry } from './helpers/servedModel';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';
import { waitForSandboxPoolRoom } from './helpers/sandboxPool';

// Too large to work out by eye, so the answer can only quote it from the command's output.
const BASE = randomInt(100_000, 1_000_000);
const EXPONENT = randomInt(100_000, 1_000_000);
const MODULUS = 999_999_937;
function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
	let result = 1n;
	let b = base % modulus;
	for (let e = exponent; e > 0n; e >>= 1n) {
		if (e & 1n) result = (result * b) % modulus;
		b = (b * b) % modulus;
	}
	return result;
}
// What `python3 -c 'print(pow(BASE, EXPONENT, MODULUS))'` prints.
const RESULT = modPow(BigInt(BASE), BigInt(EXPONENT), BigInt(MODULUS)).toString();

const PROMPT = [
	'Start this as a background task with run_in_background, not in this turn: use run_command in the sandbox to run',
	`\`sleep 60; python3 -c 'print(pow(${BASE}, ${EXPONENT}, ${MODULUS}))'\``,
	'and then tell me the number it printed.'
].join(' ');

async function addWelcomeHandler(page: Page): Promise<void> {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
}

type Task = { state: string; createdAt: string };

/** The state of the conversation's newest background task, as the notice above the composer reads it. */
async function newestTaskState(
	request: APIRequestContext,
	conversationPath: string
): Promise<string> {
	const res = await request.get(`${conversationPath}/background-tasks`);
	if (!res.ok()) return `http ${res.status()}`;
	const { tasks } = (await res.json()) as { tasks: Task[] };
	const newest = [...tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
	return newest?.state ?? 'none';
}

/** A signed-in fresh account on the sandbox, at a composer pinned to Large 4. */
async function openComposer(page: Page, context: BrowserContext, baseURL: string) {
	await addWelcomeHandler(page);
	// The sandbox and long tasks are for signed-in accounts.
	await signInAsFreshUser(page);
	await setFlagOverrides(context, baseURL, { 'one-chat-sandbox': true });
	await page.goto(pinnedChatEntry(LARGE4_MODEL), { waitUntil: 'commit' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	return composer;
}

test(
	'a long task started in chat finishes on the worker after the tab is closed, and the reopened conversation shows its answer',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(480_000);
		const composer = await openComposer(page, context, baseURL!);
		await waitForSandboxPoolRoom();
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

		const newestState = () => newestTaskState(context.request, conversationPath);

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
		// Compared as text, so a miss prints what the answers do say: the worker's own record is not reachable
		// from CI, and "element not found" cannot tell a command that never ran from an answer that dropped it.
		await expect
			.poll(
				async () =>
					(await again.locator('[data-message-role="assistant"]').allInnerTexts()).join('\n---\n'),
				{ timeout: 30_000, message: "the task's answer quotes the number its command printed" }
			)
			.toContain(RESULT);
		await expect(
			again.getByTestId('background-task-notice'),
			'a finished task leaves no notice above the composer'
		).toHaveCount(0);
	}
);

// 6,000 rows whose amounts hang on a per-run seed: an exact row count and total can only come from code that
// read the whole file, not from a model reading it by eye.
const SEED = randomInt(1000);
const ROWS = 6000;
const amounts = Array.from({ length: ROWS }, (_, i) => ((i * 37) % 1000) + SEED);
const CSV =
	[
		'order,amount,region',
		...amounts.map((a, i) => `ord-${String(i).padStart(5, '0')},${a},north-east`)
	].join('\n') + '\n';
const SUM = amounts.reduce((s, a) => s + a, 0);

test(
	'a long task reads a file attached earlier in the chat: the worker opens it and the answer totals all of it',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(480_000);
		const composer = await openComposer(page, context, baseURL!);

		const name = 'orders.csv';
		await expect(async () => {
			await page
				.locator('input[type=file]')
				.first()
				.setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(CSV) });
			await expect(page.getByText(name).first()).toBeVisible({ timeout: 5_000 });
		}).toPass({ timeout: 45_000 });
		await composer.fill(
			'Here is orders.csv. Do not analyse it yet; just reply with the word Received.'
		);
		await composer.press('Enter');
		await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
		const conversationPath = new URL(page.url()).pathname;
		await expect(
			turnDone(page.locator('[data-message-role="assistant"]').last()),
			'the first turn never finished'
		).toBeVisible({ timeout: 120_000 });

		await waitForSandboxPoolRoom();
		await composer.fill(
			'Now start a background task with run_in_background, not in this turn: use run_code with pandas on the orders.csv I attached earlier, count its data rows and sum the amount column, and reply with one line exactly like ROWS=<n> SUM=<total>.'
		);
		await composer.press('Enter');
		await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 120_000 });
		await expect
			.poll(() => newestTaskState(context.request, conversationPath), {
				timeout: 300_000,
				intervals: [5_000],
				message: 'the worker finishes the task'
			})
			.toBe('done');

		await page.reload({ waitUntil: 'load' });
		const answer = page
			.locator('[data-message-role="assistant"]')
			.filter({ hasText: 'ROWS=' })
			.last();
		await expect(answer, 'no answer gives ROWS=, so the task never read the file').toBeVisible({
			timeout: 30_000
		});
		await expect(
			answer,
			'the answer does not count every row, so the worker did not read the whole file'
		).toContainText(`ROWS=${ROWS}`);
		await expect(answer, 'the answer does not total the whole amount column').toContainText(
			new RegExp(`SUM=${SUM}(\\.0+)?\\b`)
		);
	}
);
