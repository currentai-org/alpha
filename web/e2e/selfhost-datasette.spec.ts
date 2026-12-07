// A question about a community's own table, asked in a browser on the self-host stack with the `data`
// profile (selfhost/compose.yaml, service datasette). Run by .github/selfhost-datasette-smoke.sh, which brings
// the stack up through the README's "Answer from your own data" block, with aimock as the model
// (.github/deploy-aimock.compose.yaml). The answer's step-by-step trace must show the Datasette query running,
// the answer using its result, and the row it returned, which names a value only the file in selfhost/data
// holds. aimock's fixture for each question gives its answer only when that result holds the value. The
// question is asked signed in, since a guest's turn gets no Datasette tool unless the operator sets
// DATASETTE_GUESTS=true; the same question from a guest must run no query and bring back no value. With
// DATA_ABSENT=1 (Datasette stopped) no query may run and the value may appear nowhere in the trace.
//
// With a real model in place of aimock, DATA_LIVE=1 also checks the answer's own words name the value:
//   cd web && DATA_LIVE=1 DATA_QUESTION='...' DATA_VALUE='...' pnpm exec playwright test --config=e2e/selfhost-datasette.config.ts
//
// Environment: SELFHOST_BASE_URL (default http://localhost:3000), DATA_QUESTION and DATA_VALUE (default the
// example survey's tree question and its answer), DATA_ABSENT, DATA_LIVE, and SELFHOST_DIR for the stack
// whose database holds the sign-in code (selfhost-stack.ts).
import { test, expect, type Page } from '@playwright/test';
import { dismissWelcome, signInByEmailCode } from './selfhost-stack';
import { turnDone } from './scenarios/helpers/turn';

const COMPOSER = 'Message AI Potluck';
const QUESTION =
	process.env.DATA_QUESTION ?? 'Which tree was planted on Quillfeather Lane in 2019?';
const VALUE = process.env.DATA_VALUE ?? 'Sorbus torminalis';
const ABSENT = process.env.DATA_ABSENT === '1';
const LIVE = process.env.DATA_LIVE === '1';
// The step the app records for a Datasette query that answered (messages/en.json, message_mcpWhatOk).
const QUERY_RAN = 'execute_sql on datasette: it ran';
const QUERY_USED = `${QUERY_RAN}, and the answer used its result.`;

/** Asks QUESTION, signed in as a new account unless `as` is 'guest', and waits for the turn to finish. */
async function ask(page: Page, as: 'signed-in' | 'guest' = 'signed-in'): Promise<void> {
	await dismissWelcome(page);
	if (as === 'signed-in') {
		const base = test.info().project.use.baseURL ?? 'http://localhost:3000';
		await signInByEmailCode(page.request, base, `data-${Date.now()}@example.org`);
	}
	await page.goto('/', { waitUntil: 'commit' });
	const composer = page.getByLabel(COMPOSER);
	await composer.click({ timeout: 60_000 });
	await composer.fill(QUESTION);
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
	const reply = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(reply), 'the turn never finished').toBeVisible({ timeout: 150_000 });
}

/** The X-ray "Step by step" text for the last answer: each MCP call's step carries its input and output.
 *  Opened through the composer's X-ray pill, which opens on the latest answer: aimock reports no served
 *  model, so the answer's own "How this answer was made" button (AnswerFooter) is not drawn. */
async function stepByStep(page: Page): Promise<string> {
	const pill = page.getByRole('button', { name: /^X-ray — see what happened/ });
	if ((await pill.getAttribute('aria-expanded', { timeout: 15_000 })) !== 'true') {
		await pill.click({ timeout: 15_000 });
	}
	await page.getByRole('tab', { name: 'Step by step' }).click({ timeout: 10_000 });
	const steps = page.locator('[data-xray-steps]');
	await expect(steps.locator('[data-step-by-step]')).toBeVisible({ timeout: 10_000 });
	const text = await steps.innerText();
	await page.keyboard.press('Escape');
	return text;
}

test(
	ABSENT
		? 'with Datasette stopped, no query runs and no value from the file reaches the answer'
		: 'a question about the data runs a Datasette query whose row, used by the answer, names a value only the file holds',
	async ({ page }) => {
		test.skip(LIVE, 'DATA_LIVE runs the live-model test below instead');
		await ask(page);
		const trace = await stepByStep(page);
		if (ABSENT) {
			expect(trace, 'a Datasette query ran with Datasette stopped').not.toContain(QUERY_RAN);
			expect(trace, 'the value appears with no Datasette to read it from').not.toContain(VALUE);
		} else {
			expect(trace, 'no Datasette query ran, or the answer did not use its result').toContain(
				QUERY_USED
			);
			expect(trace, 'the query returned no row naming the value the file holds').toContain(VALUE);
		}
	}
);

test("a guest's question about the data runs no Datasette query and gets no value from the file", async ({
	page
}) => {
	test.skip(LIVE || ABSENT, 'asked once, with Datasette up and the mock model');
	await ask(page, 'guest');
	const trace = await stepByStep(page);
	expect(trace, "a Datasette query ran on a guest's turn").not.toContain(QUERY_RAN);
	expect(trace, "the file's value reached a guest").not.toContain(VALUE);
});

test(
	'with a real model, a question about the data is answered in words that name the value the file holds',
	{ tag: ['@live-model'] },
	async ({ page }) => {
		test.skip(!LIVE || ABSENT, 'needs DATA_LIVE=1 and a real model');
		await ask(page);
		const reply = page.locator('[data-message-role="assistant"]').last();
		const answer = (await reply.locator('.prose').allInnerTexts()).join('\n');
		expect(await stepByStep(page), 'no Datasette query ran').toContain(QUERY_RAN);
		expect(answer, 'the answer does not name the value the file holds').toContain(VALUE);
	}
);
