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
import { test, expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dismissWelcome, psql, setupCodeHeaders } from './selfhost-stack';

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
			headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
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

/**
 * Signs up a fresh account with the sandbox's run_code set to ask first, asks for a long task, allows its start,
 * and closes the tab. Resolves once the task's own turn has opened its card on the worker and the task parked
 * there, with the conversation, the card's id and when the card opened.
 */
async function parkATask(
	context: BrowserContext
): Promise<{ conversationId: string; confirmId: string; cardOpenedAt: number }> {
	const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
		headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
		data: {
			email: `longtask-ask-${randomUUID()}@example.org`,
			password: 'deploy-longtask-password',
			name: ''
		}
	});
	expect(signedUp.status(), 'sign-up answers 200').toBe(200);
	const asked = await context.request.post('/settings', {
		headers: { 'Content-Type': 'application/json', Origin: base },
		data: { mcpToolPolicies: { sandbox__run_code: 'ask' } }
	});
	expect(asked.status(), 'saving run_code as ask-first answers 200').toBe(200);

	const page = await context.newPage();
	await dismissWelcome(page);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const composer = page.getByRole('textbox', { name: /^Message/ }).first();
	await composer.click({ timeout: 60_000 });
	await composer.fill('LONGTASK-ASK: build the shapes package');
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
	const conversationId = new URL(page.url()).pathname.split('/').pop()!;
	await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 90_000 });
	await expect(
		page.getByText('It is queued and runs as the next turn of this conversation')
	).toBeVisible({ timeout: 60_000 });
	await page.close();

	// The task's turn reaches its card on the worker. Read from the saved conversation, as a page would.
	let confirmId = '';
	const openCard = async () => {
		const r = await context.request.get(`/api/v2/conversations/${conversationId}`);
		if (!r.ok()) return false;
		const conv = (await r.json()) as {
			json?: {
				messages?: Array<{
					from: string;
					agentConfirmations?: Array<{ decision?: string; confirmId: string }>;
				}>;
			};
		};
		const last = conv.json?.messages?.filter((m) => m.from === 'assistant').at(-1);
		confirmId = last?.agentConfirmations?.find((c) => !c.decision)?.confirmId ?? '';
		return Boolean(confirmId);
	};
	await expect
		.poll(openCard, {
			timeout: 120_000,
			intervals: [1_000],
			message: "the task's turn opens its card on the worker"
		})
		.toBe(true);
	const cardOpenedAt = Date.now();
	await expect.poll(() => taskState(conversationId), { timeout: 30_000 }).toBe('parked');
	return { conversationId, confirmId, cardOpenedAt };
}

/** Opens the conversation from `/`, through the rail, as a person coming back to it would. */
async function reopen(context: BrowserContext, conversationId: string): Promise<Page> {
	const again = await context.newPage();
	await dismissWelcome(again);
	await again.goto('/', { waitUntil: 'load' });
	const row = again.locator(`a[href$="/conversation/${conversationId}"]:visible`).first();
	await expect(row, 'the conversation is in the rail').toBeVisible({ timeout: 30_000 });
	await row.click();
	await again.waitForURL(new RegExp(`/conversation/${conversationId}$`), { timeout: 30_000 });
	return again;
}

// The person has set the sandbox's run_code to ask first (Settings → Connectors), so the task's own turn
// stops at a card on the worker, and the task parks there, holding no worker slot. They close the tab before it
// opens and wait on the new-chat page: once the task parks, the rail marks its conversation and a notification
// (they asked for one on the notice) says it needs them. Opening the notification lands on the card, and the
// conversation says the task waits on it. They
// answer after a browser turn's 90 s window has passed, because a parked card stays open for hours, and the task
// finishes.
test('a long task parked at its own card shows the card on a reopened page, and a yes after 90 s finishes it', async ({
	browser
}) => {
	test.setTimeout(300_000);
	const context = await browser.newContext({
		baseURL: base,
		viewport: { width: 1280, height: 900 }
	});
	try {
		const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
			headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
			data: {
				email: `longtask-ask-${randomUUID()}@example.org`,
				password: 'deploy-longtask-password',
				name: ''
			}
		});
		expect(signedUp.status(), 'sign-up answers 200').toBe(200);
		const asked = await context.request.post('/settings', {
			headers: { 'Content-Type': 'application/json', Origin: base },
			data: { mcpToolPolicies: { sandbox__run_code: 'ask' } }
		});
		expect(asked.status(), 'saving run_code as ask-first answers 200').toBe(200);
		// A stand-in for the browser's Notification, since headless Chromium shows none: it starts unasked, keeps
		// the person's yes across pages as a browser does, and records each notification so the walk can read and
		// click it.
		await context.addInitScript(() => {
			const w = window as unknown as { __notifications: unknown[]; Notification: unknown };
			w.__notifications = [];
			class RecordedNotification {
				title: string;
				body?: string;
				tag?: string;
				onclick: (() => void) | null = null;
				constructor(title: string, opts?: { body?: string; tag?: string }) {
					this.title = title;
					this.body = opts?.body;
					this.tag = opts?.tag;
					w.__notifications.push(this);
				}
				close() {}
				static get permission() {
					return localStorage.getItem('__notify') === 'granted' ? 'granted' : 'default';
				}
				static async requestPermission() {
					localStorage.setItem('__notify', 'granted');
					return 'granted';
				}
			}
			w.Notification = RecordedNotification;
		});

		const page = await context.newPage();
		await dismissWelcome(page);
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const composer = page.getByRole('textbox', { name: /^Message/ }).first();
		await composer.click({ timeout: 60_000 });
		await composer.fill('LONGTASK-NOTIFY: build the shapes package');
		await composer.press('Enter');
		await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
		const conversationId = new URL(page.url()).pathname.split('/').pop()!;
		await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 90_000 });
		await expect(
			page.getByText('It is queued and runs as the next turn of this conversation')
		).toBeVisible({ timeout: 60_000 });
		// While the task is on its way, the notice offers to say when it needs the person, and they take it. The
		// offer goes once the task parks at its card (BackgroundTaskNotice.svelte), so LONGTASK-NOTIFY-RUN's first
		// round answers 8 s late (fixtures.json): without that hold the worker could park before this click lands.
		await page.getByTestId('background-task-notify').click({ timeout: 30_000 });
		await expect(page.getByText("You'll get a notification if it needs you.")).toBeVisible();
		await page.close();

		// They wait elsewhere: the new-chat page, open while the task runs on with no tab on its conversation.
		const again = await context.newPage();
		await dismissWelcome(again);
		await again.goto('/', { waitUntil: 'load' });
		const row = again.locator(`a[href$="/conversation/${conversationId}"]:visible`).first();
		await expect(row, 'the conversation is in the rail').toBeVisible({ timeout: 30_000 });

		// The task's turn reaches its card on the worker. Read from the saved conversation, as a page would.
		const openCard = async () => {
			const r = await context.request.get(`/api/v2/conversations/${conversationId}`);
			if (!r.ok()) return false;
			const conv = (await r.json()) as {
				json?: {
					messages?: Array<{ from: string; agentConfirmations?: Array<{ decision?: string }> }>;
				};
			};
			const last = conv.json?.messages?.filter((m) => m.from === 'assistant').at(-1);
			return Boolean(last?.agentConfirmations?.some((c) => !c.decision));
		};
		await expect
			.poll(openCard, {
				timeout: 120_000,
				intervals: [1_000],
				message: "the task's turn opens its card on the worker"
			})
			.toBe(true);
		const cardOpenedAt = Date.now();
		await expect.poll(() => taskState(conversationId), { timeout: 30_000 }).toBe('parked');

		// From the new-chat page, the rail marks the conversation as waiting on the person once the task parks,
		// without a reload. The marker sits in the row's list item beside its link (Sidebar.Item), not inside it.
		const railItem = (p: Page) =>
			p
				.locator('li')
				.filter({ has: p.locator(`a[href$="/conversation/${conversationId}"]:visible`) });
		await expect(
			railItem(again).getByTestId('conversation-waiting-marker'),
			'the rail marks the conversation whose task parked, seen from the new-chat page'
		).toBeVisible({ timeout: 30_000 });
		await expect(
			railItem(again).getByRole('img', { name: 'A long task here needs your answer' })
		).toBeVisible();
		// And the open tab notified them, once.
		const notifications = () =>
			again.evaluate(() =>
				(
					window as unknown as { __notifications: { title: string; body?: string }[] }
				).__notifications.map((n) => ({ title: n.title, body: n.body }))
			);
		await expect
			.poll(notifications, {
				timeout: 30_000,
				message: 'a notification says the task needs an answer'
			})
			.toEqual([
				{
					title: 'A long task needs your answer',
					body: expect.stringContaining('waiting on a question')
				}
			]);
		// Opening the notification lands on the conversation, where the card is.
		await again.evaluate(() =>
			(
				window as unknown as { __notifications: { onclick: (() => void) | null }[] }
			).__notifications[0].onclick?.()
		);
		await again.waitForURL(new RegExp(`/conversation/${conversationId}$`), { timeout: 30_000 });
		const allow = again.getByRole('button', { name: 'Allow', exact: true });
		await expect(allow, "the reopened conversation shows the task's card").toBeVisible({
			timeout: 30_000
		});
		await expect(
			again.locator('[data-testid="background-task-notice"][data-state="parked"]'),
			'the reopened conversation says the task waits on the card'
		).toBeVisible({ timeout: 30_000 });

		// Past a browser turn's 90 s window, the card is still open and a yes still runs the step.
		const left = cardOpenedAt + 95_000 - Date.now();
		if (left > 0) await again.waitForTimeout(left);
		await expect(allow, 'the card is still open after 90 s').toBeVisible();
		await allow.click();
		await expect(
			again.getByText('The asked-for step ran after the card.'),
			'the task finishes after the late yes'
		).toBeVisible({
			timeout: 90_000
		});
		expect(taskState(conversationId)).toBe('done');
		await expect(
			railItem(again).getByTestId('conversation-waiting-marker'),
			'the rail marker goes once the card is answered'
		).toHaveCount(0, { timeout: 30_000 });
		// The answer carried on under its card: the finished answer still holds the card, now decided (no Allow
		// left on it), and there is no second answer to page to.
		const answer = again.locator('[data-message-role="assistant"]').last();
		await expect(
			answer.locator('[data-agent-confirm-card]'),
			'the card stays in the finished answer'
		).toHaveCount(1);
		await expect(
			answer.getByRole('button', { name: 'Allow', exact: true }),
			'the card in the finished answer is decided'
		).toHaveCount(0);
		await expect(
			again.getByRole('button', { name: 'Previous version' }),
			'no second answer beside the parked one'
		).toHaveCount(0);
		// The park ended its turn on an error; the finished answer shows no "couldn't answer" Retry banner from it.
		await expect(
			answer.getByRole('alert').getByRole('button', { name: 'Retry', exact: true }),
			'the finished answer carries no Retry banner from its park'
		).toHaveCount(0);
		// The card sits where the turn parked: the text the task wrote before it, the card, then what it wrote
		// after the yes. The same after a reload, which reads the stored answer. The text before the card is longer
		// than a round's narration hold (NARRATION_HOLD_CHARS), so it is answer text, not a status.
		const inOrder = async (when: string) => {
			const reply = again.locator('[data-message-role="assistant"]').last();
			const top = async (l: Locator) => (await l.boundingBox())!.y;
			const before = reply.getByText(
				'The shapes package starts with one module, circle.py, which holds an area function that takes a radius and returns pi times the radius squared. It has no dependencies beyond the standard library, so it runs the same in the sandbox as on any machine with Python 3. The next step writes the file and runs it once to check that the function prints the area it should, and running code in the sandbox asks you first.',
				{ exact: true }
			);
			const card = reply.locator('[data-agent-confirm-card]');
			const after = reply.getByText('The asked-for step ran after the card.', { exact: true });
			await expect(
				before,
				`${when}: the text written before the card is on the page`
			).toBeVisible();
			await expect(after, `${when}: the text written after the yes is on the page`).toBeVisible();
			const [b, c, a] = [await top(before), await top(card), await top(after)];
			expect(b, `${when}: the card sits below the text written before it`).toBeLessThan(c);
			expect(c, `${when}: the card sits above the text written after the yes`).toBeLessThan(a);
		};
		await inOrder('live');
		await again.reload();
		await inOrder('after a reload');
	} finally {
		await context.close();
	}
});

// The person cancels a long task while it waits on its card. The card closes with it: it reads as canceled and
// offers no Allow or Deny, also after a reload, which reads the stored conversation. An Allow sent anyway, from a
// tab that still showed the card, is refused, and the task stays canceled without running its step.
test('canceling a long task parked at its card closes the card, and a late yes runs nothing', async ({
	browser
}) => {
	test.setTimeout(240_000);
	const context = await browser.newContext({
		baseURL: base,
		viewport: { width: 1280, height: 900 }
	});
	try {
		const { conversationId, confirmId } = await parkATask(context);
		const again = await reopen(context, conversationId);
		const card = again.locator('[data-agent-confirm-card]').last();
		await expect(
			card.getByRole('button', { name: 'Allow', exact: true }),
			"the reopened page shows the task's card"
		).toBeVisible({
			timeout: 30_000
		});
		const notice = again.locator('[data-testid="background-task-notice"][data-state="parked"]');
		await notice.getByRole('button', { name: 'Cancel', exact: true }).click();
		await expect.poll(() => taskState(conversationId), { timeout: 30_000 }).toBe('canceled');

		const closed = async (when: string) => {
			const shown = again.locator('[data-agent-confirm-card]').last();
			await expect(shown, `${when}: the card reads as canceled`).toContainText('Canceled.', {
				timeout: 30_000
			});
			await expect(
				shown.getByRole('button', { name: 'Allow', exact: true }),
				`${when}: no Allow is offered`
			).toHaveCount(0);
			await expect(
				shown.getByRole('button', { name: 'Deny', exact: true }),
				`${when}: no Deny is offered`
			).toHaveCount(0);
		};
		await closed('live');
		await again.reload();
		await closed('after a reload');

		// A tab that still showed the card sends its Allow: refused as already answered, and nothing is queued.
		const late = await context.request.post(`/conversation/${conversationId}/elicitation`, {
			headers: { 'Content-Type': 'application/json', Origin: base },
			data: { elicitationId: confirmId, action: 'accept' }
		});
		expect(late.status(), 'an Allow sent after the cancel is refused').toBe(409);
		await again.waitForTimeout(5_000);
		expect(taskState(conversationId), 'the task stays canceled').toBe('canceled');
		await expect(
			again.getByText('The asked-for step ran after the card.'),
			'the step never ran'
		).toHaveCount(0);
	} finally {
		await context.close();
	}
});

// A file the model writes in the conversation's sandbox comes back to the person on the self-host's own
// Docker sandbox, as it does on hosted E2B (scenarios/sandbox-file-handback.spec.ts). aimock's
// HANDBACK-BROWSER fixtures call write_file with a fixed CSV in an ordinary chat turn; the answer shows a
// card for it, the card downloads exactly those bytes, and the card is still there after a reload.
const HANDBACK_CSV = 'day,height\nmon,1.2\ntue,1.4\n';

test('a file the model writes in the Docker sandbox shows on the answer and downloads with the bytes it wrote', async ({
	browser
}) => {
	const context = await browser.newContext({
		baseURL: base,
		viewport: { width: 1280, height: 900 },
		acceptDownloads: true
	});
	try {
		const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
			headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
			data: {
				email: `handback-${randomUUID()}@example.org`,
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
		await composer.fill('HANDBACK-BROWSER: save the tides table as tides.csv');
		await composer.press('Enter');
		await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });

		const reply = page.locator('[data-message-role="assistant"]').last();
		await expect(reply.getByText('tides.csv is saved in the workspace.')).toBeVisible({
			timeout: 90_000
		});
		const card = reply.getByRole('button', { name: 'Download tides.csv' });
		await expect(card, 'the answer shows no card for the file the model wrote').toBeVisible({
			timeout: 30_000
		});
		const [download] = await Promise.all([page.waitForEvent('download'), card.click()]);
		expect(download.suggestedFilename()).toBe('tides.csv');
		expect(
			await readFile(await download.path(), 'utf8'),
			'the download is not what the model wrote'
		).toBe(HANDBACK_CSV);

		// A reload reads the file from the stored conversation, not from the live turn.
		await page.reload();
		await expect(
			page
				.locator('[data-message-role="assistant"]')
				.last()
				.getByRole('button', { name: 'Download tides.csv' }),
			'the card did not survive a reload'
		).toBeVisible({ timeout: 30_000 });
	} finally {
		await context.close();
	}
});

// A task that runs the same tool twice. The person has run_code on ask first, so the task parks at its first
// call. They choose "Always allow" on the card: that call runs, the second runs with no card, and Settings →
// Connectors shows run_code as always allowed. Set back to ask first there, the next task parks at its card again.
test('always allow on a long task card runs the call and the next one without a card, and ask first in settings brings the card back', async ({
	browser
}) => {
	test.setTimeout(300_000);
	const context = await browser.newContext({
		baseURL: base,
		viewport: { width: 1280, height: 900 }
	});
	try {
		const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
			headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
			data: {
				email: `longtask-always-${randomUUID()}@example.org`,
				password: 'deploy-longtask-password',
				name: ''
			}
		});
		expect(signedUp.status(), 'sign-up answers 200').toBe(200);
		const asked = await context.request.post('/settings', {
			headers: { 'Content-Type': 'application/json', Origin: base },
			data: { mcpToolPolicies: { sandbox__run_code: 'ask' } }
		});
		expect(asked.status(), 'saving run_code as ask-first answers 200').toBe(200);

		const page = await context.newPage();
		await dismissWelcome(page);

		/** Starts the two-step task from `/` and returns its conversation once it has parked at its card. */
		const startTask = async () => {
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			const composer = page.getByRole('textbox', { name: /^Message/ }).first();
			await composer.click({ timeout: 60_000 });
			await composer.fill('LONGTASK-ALWAYS: build the shapes package');
			await composer.press('Enter');
			await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
			const conversationId = new URL(page.url()).pathname.split('/').pop()!;
			await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 90_000 });
			await expect(
				page.getByText('It is queued and runs as the next turn of this conversation')
			).toBeVisible({ timeout: 60_000 });
			await expect
				.poll(() => taskState(conversationId), {
					timeout: 120_000,
					intervals: [1_000],
					message: 'the task parks at its first run_code card'
				})
				.toBe('parked');
			// The card was written on the worker; the page shows it once loaded again.
			await page.reload({ waitUntil: 'load' });
			return conversationId;
		};

		const first = await startTask();
		const always = page.getByRole('button', { name: 'Always allow', exact: true });
		await expect(always, "the task's card offers always allow").toBeVisible({ timeout: 30_000 });
		await always.click();
		await expect(
			page.locator('[data-always-allow-note]'),
			'the card says the choice holds for later chats and where to change it'
		).toContainText('Settings → Connectors', { timeout: 15_000 });
		await expect
			.poll(() => taskState(first), {
				timeout: 180_000,
				intervals: [2_000],
				message: 'the task runs both steps and finishes, never parking at a second card'
			})
			.toBe('done');
		// Each step prints its joined text only when its code ran, never from the call's arguments.
		const conv = await (await context.request.get(`/api/v2/conversations/${first}`)).text();
		expect(conv, 'the call allowed on the card ran').toContain('first-step-ran');
		expect(conv, 'the next call to run_code ran with no card').toContain('second-step-ran');

		// Settings → Connectors, reached from the card's own link, shows run_code as always allowed.
		await page.locator('[data-always-allow-note] a').click();
		await page.waitForURL(/\/settings\/connectors$/, { timeout: 30_000 });
		const runCode = page.locator('[data-connector-tool="sandbox__run_code"]');
		await expect(
			runCode.getByRole('radio', { name: 'Always allow' }),
			'settings show run_code allowed'
		).toBeChecked({
			timeout: 30_000
		});
		await runCode.getByRole('radio', { name: 'Ask first' }).click();
		await expect(runCode.getByRole('radio', { name: 'Ask first' })).toBeChecked();
		await page.reload({ waitUntil: 'load' });
		await expect(
			page
				.locator('[data-connector-tool="sandbox__run_code"]')
				.getByRole('radio', { name: 'Ask first' }),
			'ask first is saved'
		).toBeChecked({ timeout: 30_000 });

		// Back on ask first, the next task's run_code call waits at its card again.
		const second = await startTask();
		await expect(
			page.getByRole('button', { name: 'Always allow', exact: true }),
			'the card is back on the next task'
		).toBeVisible({ timeout: 30_000 });
		expect(taskState(second)).toBe('parked');
	} finally {
		await context.close();
	}
});
