// e2e-product: @chat
// e2e-area: @agent
// A file the model writes in the conversation's sandbox comes back to the person. The turn lists the
// workspace around its writing calls, saves each new file with the conversation and shows it on the
// answer as a card (mcp/sandboxFiles.ts): a CSV downloads with the bytes the model wrote, and a chart
// drawn with matplotlib shows as a picture. The answer's step-by-step names each call it made.
//
// @no-replay: the file is written by a live model in a live sandbox. e2e.yml's mock-model run
// leaves it out; no-replay-develop.yml runs it signed in against develop after each deploy and
// nightly. By hand: SCENARIO_BASE_URL=<a preview> pnpm test:e2e:scenarios <this file>.
// Preview-only: production refuses the override.
import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from './helpers/test';
import { LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated } from './helpers/composer';
import { pinnedChatEntry } from './helpers/servedModel';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';
import { openStepByStep } from './helpers/xray';
import { waitForSandboxPoolRoom } from './helpers/sandboxPool';

const CSV = 'day,height\nmon,1.2\ntue,1.4\n';
const CSV_PROMPT = `Use your write_file tool to save a file named tides.csv in the workspace with exactly this content, then tell me it is saved:\n\n${CSV}`;
const CHART_PROMPT =
	'Use run_code to draw a line chart of y = x squared for x from 0 to 10 with matplotlib and save it as chart.png in the workspace. Then tell me it is saved.';

async function askInNewChat(page: Page, prompt: string) {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
	// The sandbox is for signed-in accounts; a guest is offered none.
	await signInAsFreshUser(page);
	await page.goto(pinnedChatEntry(LARGE4_MODEL), { waitUntil: 'commit' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await waitForSandboxPoolRoom();
	await composer.fill(prompt);
	await composer.press('Enter');
	const reply = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(reply), 'the turn never finished').toBeVisible({ timeout: 150_000 });
	return reply;
}

test(
	'a CSV the model writes in the sandbox shows on the answer and downloads with the bytes it wrote',
	{ tag: ['@preview-only', '@no-replay'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(240_000);
		await setFlagOverrides(context, baseURL!, { 'one-chat-sandbox': true });
		const reply = await askInNewChat(page, CSV_PROMPT);

		// The answer's step-by-step still names the call after the turn ends. The live log's tool rows go as
		// soon as the answer starts (liveRequestLabels.ts returns none once answered), so a short turn can
		// pass between two polls of them. Asked for write_file, a model sometimes reaches for write_table, which
		// writes the same file and is handed back the same way (mcp/sandboxFiles.ts PATH_TOOLS).
		await openStepByStep(page, reply, {
			disclosure: { timeout: 30_000 },
			tab: { timeout: 10_000 }
		});
		const steps = page.locator('[data-xray-steps]');
		await expect(steps.locator('[data-step-by-step]')).toBeVisible({ timeout: 10_000 });
		const stepText = await steps.innerText();
		const wrote =
			/(write_file|write_table) on sandbox: it ran[\s\S]*wrote tides\.csv \((?:\d+ rows, )?(\d+) bytes/.exec(
				stepText
			);
		expect(
			wrote,
			'the step-by-step shows no sandbox call that ran and wrote tides.csv'
		).not.toBeNull();
		// write_file saves the text as given, and a model may leave the last newline out of its call, so the size
		// the tool reported is what the download has to match, and the text is compared without that newline.
		// write_table saves a CSV through Python's csv module, which ends
		// each row with CRLF (RFC 4180; sandbox/api/sandbox_mcp.py table_bytes), so those are its bytes.
		const written = wrote![1] === 'write_table' ? CSV.replaceAll('\n', '\r\n') : CSV;
		await page.keyboard.press('Escape');

		const card = reply.getByRole('button', { name: 'Download tides.csv' });
		await expect(card, 'the answer shows no card for the file the model wrote').toBeVisible({
			timeout: 10_000
		});
		const [download] = await Promise.all([page.waitForEvent('download'), card.click()]);
		expect(download.suggestedFilename()).toBe('tides.csv');
		const path = await download.path();
		const downloaded = await readFile(path);
		expect(downloaded.byteLength, 'the download is not the size the tool reported').toBe(
			Number(wrote![2])
		);
		const withoutLastNewline = (text: string) => text.replace(/\r?\n$/, '');
		expect(
			withoutLastNewline(downloaded.toString('utf8')),
			'the download is not what the model wrote'
		).toBe(withoutLastNewline(written));

		// A reload reads the file from the stored conversation, not from the live turn.
		await page.reload();
		await expect(
			page
				.locator('[data-message-role="assistant"]')
				.last()
				.getByRole('button', { name: 'Download tides.csv' }),
			'the card did not survive a reload'
		).toBeVisible({ timeout: 30_000 });
	}
);

test(
	'a chart the model draws with matplotlib shows on the answer as a picture',
	{ tag: ['@preview-only', '@no-replay'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(240_000);
		await setFlagOverrides(context, baseURL!, { 'one-chat-sandbox': true });
		const reply = await askInNewChat(page, CHART_PROMPT);

		const picture = reply.locator('img[src*="/agent-artifact/chart.png"]');
		await expect(picture, 'the answer shows no picture of the chart').toBeVisible({
			timeout: 10_000
		});
		// The picture loaded: a broken image has no natural width.
		await expect
			.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth), {
				timeout: 15_000
			})
			.toBeGreaterThan(0);
	}
);
