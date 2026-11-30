// A long task outlives its tab. On a self-host release running the worker, a person asks for a task too long
// for a turn, says yes to running it in the background, and closes the page. The worker runs the task as the
// conversation's next turn; opening the conversation again shows that answer.
//
// The model decides whether to offer the task, so the prompt asks for a multi-file package and says to run
// it in the background. A nonce in the package name keeps an answer from another conversation from passing.
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { dismissWelcome, signInByEmailCode } from './selfhost-stack';

const base = process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000';

type Task = { id: string; state: string; createdAt: string };
type Message = { id: string; from: string; content?: string; createdAt?: string };

test('a long task said yes to finishes after the page is closed, and the reopened conversation shows its answer', async ({
	browser
}) => {
	const nonce = randomBytes(3).toString('hex');
	const pkg = `shapes_${nonce}`;
	const context = await browser.newContext();
	await signInByEmailCode(context.request, base, `long-task-${nonce}@example.org`);

	const page = await context.newPage();
	await dismissWelcome(page);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const composer = page.getByRole('textbox', { name: /^Message/ }).first();
	await composer.fill(
		`Build a Python package named ${pkg} with circle.py and square.py, each with an area function, and a test file for each, then run the tests. It is several files, so run it in the background.`
	);
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
	const conversationId = page.url().match(/\/conversation\/([a-f0-9]+)/)![1];

	const allow = page.getByRole('button', { name: 'Allow', exact: true });
	await expect(allow, 'the model offers to run the task in the background').toBeVisible({
		timeout: 180_000
	});
	await allow.click();
	await expect(page.getByText('Allowed.')).toBeVisible({ timeout: 30_000 });
	await page.close();

	// The page is gone; only the server and the worker are left to finish the task.
	const tasksUrl = `/chat/conversation/${conversationId}/background-tasks`;
	let task: Task | undefined;
	await expect
		.poll(
			async () => {
				const res = await context.request.get(tasksUrl);
				task = ((await res.json()) as { tasks: Task[] }).tasks.at(-1);
				return task?.state;
			},
			{
				message: 'the queued task finishes on the worker',
				timeout: 16 * 60_000,
				intervals: [10_000]
			}
		)
		.toBe('done');

	const stored = (await (
		await context.request.get(`/chat/api/v2/conversations/${conversationId}`)
	).json()) as {
		json?: { messages?: Message[] };
	};
	const answers = (stored.json?.messages ?? []).filter((m) => m.from === 'assistant');
	const last = answers.at(-1);
	expect(
		answers.length,
		'the task added a turn after the one that queued it'
	).toBeGreaterThanOrEqual(2);
	expect(last?.content ?? '', 'the task turn is about the package it built').toContain(pkg);

	const again = await context.newPage();
	await dismissWelcome(again);
	await again.goto(`/chat/conversation/${conversationId}`, { waitUntil: 'domcontentloaded' });
	const excerpt = (last?.content ?? '')
		.split('\n')
		.find((l) => l.includes(pkg))!
		.trim()
		.slice(0, 60);
	await expect(
		again.getByText(excerpt, { exact: false }).last(),
		'the reopened conversation shows the task answer'
	).toBeVisible({
		timeout: 60_000
	});
	await context.close();
});
