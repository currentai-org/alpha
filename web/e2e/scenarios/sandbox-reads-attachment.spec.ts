// e2e-product: @chat
// e2e-area: @agent
// A file the person attaches is in the conversation's sandbox, so code can analyse it
// (mcp/sandboxAttachments.ts). The CSV is longer than the part of an attachment the prompt carries, so
// the row count and total in the answer can only come from code that read the whole file in the workspace.
//
// @no-replay: a live model runs pandas in a live sandbox. e2e.yml's mock-model run leaves it
// out; no-replay-develop.yml runs it signed in against develop after each deploy and nightly.
// By hand: SCENARIO_BASE_URL=<a preview> pnpm test:e2e:scenarios <this file>.
// Preview-only: production refuses the override.
import { test, expect } from './helpers/test';
import { LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated } from './helpers/composer';
import { pinnedChatEntry } from './helpers/servedModel';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';
import { waitForSandboxPoolRoom } from './helpers/sandboxPool';

// 6,000 rows of about 27 characters: past the 100,000 characters of attached text the prompt carries
// (GUARD_CORPUS_CAP in src/lib/chat/server/guardScreenTypes.ts, spent on attachments after typed text in
// prepareTurnMedia.ts).
const ROWS = 6000;
const amounts = Array.from({ length: ROWS }, (_, i) => (i * 37) % 1000);
const CSV =
	[
		'order,amount,region',
		...amounts.map((a, i) => `ord-${String(i).padStart(5, '0')},${a},north-east`)
	].join('\n') + '\n';
const SUM = amounts.reduce((s, a) => s + a, 0);

test(
	'an attached CSV is in the sandbox: code reads all of it and the answer gives its row count and total',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(240_000);
		expect(CSV.length, 'the CSV must be longer than the prompt carries').toBeGreaterThan(100_000);
		await setFlagOverrides(context, baseURL!, { 'one-chat-sandbox': true });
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

		const name = 'orders.csv';
		await expect(async () => {
			await page
				.locator('input[type=file]')
				.first()
				.setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(CSV) });
			await expect(page.getByText(name).first()).toBeVisible({ timeout: 5_000 });
		}).toPass({ timeout: 45_000 });
		await waitForSandboxPoolRoom();
		await composer.fill(
			'Use run_code with pandas on the attached orders.csv in your workspace. How many data rows does it have, and what is the sum of the amount column? Reply with one line exactly like ROWS=<n> SUM=<total>.'
		);
		await composer.press('Enter');

		await expect(
			page.getByTestId('live-tool-row').filter({ hasText: 'run_code' }),
			'no run_code call showed while the turn ran'
		).toBeVisible({ timeout: 120_000 });
		const reply = page.locator('[data-message-role="assistant"]').last();
		await expect(turnDone(reply), 'the turn never finished').toBeVisible({ timeout: 150_000 });
		await expect(
			reply,
			'the answer does not count every row, so the code did not read the whole file'
		).toContainText(`ROWS=${ROWS}`);
		await expect(reply, 'the answer does not total the whole amount column').toContainText(
			new RegExp(`SUM=${SUM}(\\.0+)?\\b`)
		);
	}
);
