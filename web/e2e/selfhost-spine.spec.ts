// The spine of the one-loop plan, walked as one path on the self-host deploy stack with the agent profile
// and the worker. A signed-in person attaches a CSV and asks for multi-step work in a chat. They see the
// step that reads the file while it runs. The work past the chat turn moves to a long task, which they
// allow on its card, and they close the tab while it runs. When they come back to `/` and open the
// conversation from the rail, the task's answer is there with the cleaned CSV as a download, which passed
// the upload screen on its way in (storage/agentFiles.ts), and the chart as a picture.
//
// Two modes, one path:
// - CI (default): aimock stands in for the model (.github/deploy-aimock.compose.yaml). Its SPINE-CHAT and
//   SPINE-TASK fixtures run the code, hand the rest to run_in_background and hold the task's answer for
//   20 s, so the tab is closed before the task ends. Run by .github/deploy-agent-smoke.sh, which brings
//   the stack up first:
//     cd web && SELFHOST_DIR=../deploy SELFHOST_COMPOSE_PROFILE= pnpm exec playwright test \
//       --config=e2e/selfhost-spine.config.ts
// - Live (SPINE_LIVE=1): a real model on a self-host compose stack. The same person asks in plain words,
//   and the checks read only what a person would: the step, the card, the file and the picture.
// - Hosted (SPINE_HOSTED=1, implies live): the hosted preview with its worker. Hosted has no open sign-up
//   and no database to read, so the person is minted by the scenario suite's signInAsFreshUser (which
//   needs SCENARIO_BASE_URL, SCENARIO_DATABASE_URL and BETTER_AUTH_SECRET), and the task's state comes
//   from the conversation's background-tasks endpoint, which the notice above the composer reads. No flag
//   is forced: a signed-in account gets the sandbox by default, and the spine fails if it doesn't. The chat
//   starts on Large 4, the model the live self-host runs use, unless SPINE_MODEL says otherwise: a model
//   id pins that model, and `default` starts at `/` on whatever the preview serves a visitor first.
//
// Environment: SELFHOST_BASE_URL (default http://localhost:3000), SPINE_LIVE, SPINE_HOSTED, SPINE_MODEL,
// SPINE_ASK (`plain` for the ask that names no tool), and selfhost-stack.ts's.
import { test, expect, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dismissWelcome, psql, setupCodeHeaders } from './selfhost-stack';
import { LARGE4_MODEL } from './scenarios/helpers/chatEntry';
import { pinnedChatEntry } from './scenarios/helpers/servedModel';
import { signInAsFreshUser } from './scenarios/helpers/session';

const base = (process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const hosted = process.env.SPINE_HOSTED === '1';
const live = hosted || process.env.SPINE_LIVE === '1';
/** Where a hosted run's chat starts: Large 4 unless SPINE_MODEL names a model, or `default` for `/`. */
const hostedEntry = (() => {
	const model = process.env.SPINE_MODEL?.trim();
	if (model === 'default') return '/';
	return pinnedChatEntry(model || LARGE4_MODEL);
})();

// Six orders, two with no amount: cleaning keeps four.
const ORDERS_CSV = [
	'order,amount,region',
	'o1,12,north',
	'o2,,north',
	'o3,7,south',
	'o4,5,south',
	'o5,,east',
	'o6,9,east',
	''
].join('\n');
const KEPT = ['o1', 'o3', 'o4', 'o6'];

// A live run asks in one of two ways. The explicit ask names the tools, so a miss on it is the loop's and
// not the model's reading of the request: it is the default, the regression check. SPINE_ASK=plain asks as
// a person would, naming no tool, so its k/n is whether a visitor's own words get the work done. Both name
// the files they want back, as a person does, because the checks look for them by name.
const EXPLICIT_ASK =
	'Use run_code on the attached orders.csv (it is at attachments/orders.csv in your workspace) and tell me how many orders it has and how many have no amount. Then hand the rest to a background task with run_in_background. In that task: drop the orders with no amount, save the rest as orders-clean.csv with the same columns, and draw a bar chart of the total amount by region with matplotlib, saved as chart.png.';
const PLAIN_ASK =
	"Here are our orders. How many are there, and how many have no amount? Then clean out the ones with no amount and give me the rest as orders-clean.csv, plus a bar chart of the total amount by region as chart.png. I'm closing this tab now, so finish it while I'm gone and I'll pick it up later.";
const plain = live && process.env.SPINE_ASK === 'plain';
const ASK = !live
	? 'SPINE-CHAT: analyse the attached orders.csv, then clean it and chart it in the background'
	: plain
		? PLAIN_ASK
		: EXPLICIT_ASK;

/**
 * The newest background task's state in the conversation: from the stack's database on self-host, and from
 * the conversation's own background-tasks endpoint on hosted.
 */
async function taskState(
	request: APIRequestContext,
	conversationPath: string,
	conversationId: string
): Promise<string> {
	if (!hosted) {
		return psql(
			'alpha',
			`select state from background_tasks where conversation_id = '${conversationId}' order by created_at desc limit 1;`
		).trim();
	}
	const res = await request.get(`${conversationPath}/background-tasks`);
	if (!res.ok()) return `http ${res.status()}`;
	const { tasks } = (await res.json()) as { tasks: { state: string; createdAt: string }[] };
	return [...tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.state ?? 'none';
}

test(
	'the spine: an attached CSV is read in a visible step, a long task cleans and charts it after the tab closes, and the reopened answer has the screened file and the chart',
	{ tag: '@live-model' },
	async ({ browser }) => {
		test.setTimeout(live ? 600_000 : 300_000);
		const context = await browser.newContext({
			baseURL: base,
			viewport: { width: 1280, height: 900 },
			acceptDownloads: true
		});
		try {
			const page = await context.newPage();
			await dismissWelcome(page);
			if (hosted) {
				await signInAsFreshUser(page);
			} else {
				const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
					headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
					data: {
						email: `spine-${randomUUID()}@example.org`,
						password: 'deploy-spine-password',
						name: ''
					}
				});
				expect(signedUp.status(), 'sign-up answers 200').toBe(200);
			}
			await page.goto(hosted ? hostedEntry : '/', {
				waitUntil: 'domcontentloaded'
			});
			const composer = page.getByRole('textbox', { name: /^Message/ }).first();
			await composer.click({ timeout: 60_000 });

			// 1. Attach the CSV.
			await expect(async () => {
				await page
					.locator('input[type=file]')
					.first()
					.setInputFiles({
						name: 'orders.csv',
						mimeType: 'text/csv',
						buffer: Buffer.from(ORDERS_CSV)
					});
				await expect(page.getByText('orders.csv').first()).toBeVisible({ timeout: 5_000 });
			}, 'the CSV shows as attached in the composer').toPass({ timeout: 60_000 });
			await composer.fill(ASK);
			await composer.press('Enter');
			await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
			const conversationPath = new URL(page.url()).pathname;
			const conversationId = conversationPath.split('/').pop()!;
			const state = () => taskState(context.request, conversationPath, conversationId);

			// The plain ask is graded on what the person has when they come back (step 5), not on the route the
			// model took: a six-row job done inside the chat turn is a pass. The step row and the handoff are
			// asserted for the explicit ask, which is what proves a task outlives the closed tab, and only
			// noted for the plain one.
			const stepRow = page.getByTestId('live-tool-row').filter({ hasText: 'run_code' }).first();
			const allow = page.getByRole('button', { name: 'Allow', exact: true });
			let handedOff = true;
			if (plain) {
				const inline = page.getByRole('button', { name: 'Download orders-clean.csv' });
				// The live row is gone once the turn ends, so watch for it from the start of the turn.
				let stepSeen = false;
				void stepRow
					.waitFor({ state: 'visible', timeout: 300_000 })
					.then(() => (stepSeen = true))
					.catch(() => {});
				await expect(
					allow.or(inline).first(),
					'the turn neither asked to start a task nor gave back the cleaned file'
				).toBeVisible({ timeout: 300_000 });
				handedOff = await allow.isVisible();
				test
					.info()
					.annotations.push(
						{ type: 'handoff', description: handedOff ? 'handed off' : 'done in the chat turn' },
						{ type: 'step row', description: stepSeen ? 'shown' : 'not shown' }
					);
				if (!handedOff) {
					await expect(
						page.getByRole('button', { name: 'Stop generating' }),
						'the chat turn finishes before the tab closes'
					).toHaveCount(0, { timeout: 120_000 });
				}
			} else {
				// 2. The step that reads the file shows while the turn runs.
				await expect(
					stepRow,
					'no step row for the run_code call that reads the CSV showed while the turn ran'
				).toBeVisible({ timeout: 120_000 });
			}

			// 3. The rest moves to a long task, which the person allows on its card.
			if (handedOff) {
				await allow.click({ timeout: live ? 180_000 : 90_000 });
				await expect(
					page.getByTestId('background-task-notice'),
					'the conversation shows the task above the composer'
				).toBeVisible({ timeout: 60_000 });
			}
			if (!live) {
				await expect(
					page.getByText('orders.csv has 6 orders, 2 with no amount.'),
					"the chat turn's answer carries what the step read"
				).toBeVisible({ timeout: 60_000 });
			}

			// 4. The tab closes while the task is still on its way, so whatever finishes it is not this page.
			if (!handedOff) {
				await page.close();
			} else {
				await expect.poll(state, { timeout: 30_000 }).toMatch(/^(queued|running)$/);
				const stateAtClose = await state();
				await page.close();
				expect(stateAtClose, 'the task had not finished when the tab closed').toMatch(
					/^(queued|running)$/
				);
				await expect
					.poll(state, {
						timeout: live ? 420_000 : 180_000,
						intervals: [2_000],
						message: 'the worker finishes the task with no tab open'
					})
					.toBe('done');
			}

			// 5. Coming back from `/` through the rail, the task's answer has the cleaned file and the chart.
			const again = await context.newPage();
			await dismissWelcome(again);
			await again.goto('/', { waitUntil: 'load' });
			const row = again.locator(`a[href$="/conversation/${conversationId}"]:visible`).first();
			await expect(row, 'the conversation is in the rail').toBeVisible({ timeout: 30_000 });
			await row.click();
			await again.waitForURL(new RegExp(`/conversation/${conversationId}$`), { timeout: 30_000 });
			const answer = again.locator('[data-message-role="assistant"]').last();
			if (!live) {
				await expect(
					answer.getByText('orders-clean.csv has the 4 orders with an amount'),
					"the task's answer shows in the reopened conversation"
				).toBeVisible({ timeout: 30_000 });
			}

			if (plain) {
				// The person asked how many orders there are and how many have no amount: 6 and 2.
				const said = (await again.locator('[data-message-role="assistant"]').allInnerTexts()).join(
					'\n'
				);
				expect(said, 'the answer gives the number of orders').toMatch(/\b(6|six)\b/i);
				expect(said, 'the answer gives the number with no amount').toMatch(/\b(2|two)\b/i);
			}

			const card = answer.getByRole('button', { name: 'Download orders-clean.csv' });
			await expect(card, "the task's answer shows no card for the cleaned CSV").toBeVisible({
				timeout: 30_000
			});
			const [download] = await Promise.all([again.waitForEvent('download'), card.click()]);
			expect(download.suggestedFilename()).toBe('orders-clean.csv');
			const lines = (await readFile(await download.path(), 'utf8'))
				.split(/\r?\n/)
				.filter((l) => l.trim());
			expect(lines[0], 'the cleaned CSV keeps the header').toBe('order,amount,region');
			expect(
				lines.slice(1).map((l) => l.split(',')[0]),
				'the cleaned CSV is the orders that have an amount'
			).toEqual(KEPT);

			const picture = answer.locator('img[src*="/agent-artifact/chart.png"]');
			await expect(picture, "the task's answer shows no picture of the chart").toBeVisible({
				timeout: 30_000
			});
			await expect
				.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth), {
					timeout: 15_000,
					message: 'the chart did not load: a broken image has no natural width'
				})
				.toBeGreaterThan(0);
			await expect(
				again.getByTestId('background-task-notice'),
				'a finished task leaves no notice above the composer'
			).toHaveCount(0);
		} finally {
			await context.close();
		}
	}
);

// A person asks for a chart in an ordinary chat turn, with no long task: the model draws it in the Docker
// sandbox and the answer shows it as a picture that loads. In CI the PLOT-CHAT fixtures run the matplotlib
// code; a live run asks in plain words. Hosted is left out: its demo runs no code (deploy-demo-no-code.sh).
const PLOT_ASK = !live
	? 'PLOT-CHAT: plot compound interest on 1,000 at 5% for 10 years'
	: 'Plot how 1,000 grows over 10 years at 5% interest compounded yearly, and show me the chart.';

test(
	'a compound-interest chart asked for in a chat turn shows on the answer as a picture that loads',
	{ tag: '@live-model' },
	async ({ browser }) => {
		test.skip(hosted, 'the hosted demo runs no code');
		test.setTimeout(live ? 300_000 : 180_000);
		const context = await browser.newContext({
			baseURL: base,
			viewport: { width: 1280, height: 900 }
		});
		try {
			const signedUp = await context.request.post('/chat/api/auth/sign-up/email', {
				headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
				data: {
					email: `plot-${randomUUID()}@example.org`,
					password: 'deploy-spine-password',
					name: ''
				}
			});
			expect(signedUp.status(), 'sign-up answers 200').toBe(200);
			const page = await context.newPage();
			await dismissWelcome(page);
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			const composer = page.getByRole('textbox', { name: /^Message/ }).first();
			await composer.click({ timeout: 60_000 });
			await composer.fill(PLOT_ASK);
			await composer.press('Enter');
			await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });

			const answer = page.locator('[data-message-role="assistant"]').last();
			if (!live) {
				await expect(
					answer.getByText('1,000 grows to 1,628.89'),
					'the answer carries what the code computed'
				).toBeVisible({ timeout: 90_000 });
			}
			const picture = answer.locator('img[src*="/agent-artifact/"]').first();
			await expect(picture, 'the answer shows no picture of the chart').toBeVisible({
				timeout: live ? 240_000 : 30_000
			});
			if (!live) {
				await expect(picture).toHaveAttribute('src', /\/agent-artifact\/compound-interest\.png/);
			}
			await expect
				.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth), {
					timeout: 15_000,
					message: 'the chart did not load: a broken image has no natural width'
				})
				.toBeGreaterThan(0);
		} finally {
			await context.close();
		}
	}
);
