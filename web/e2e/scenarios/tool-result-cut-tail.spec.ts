// e2e-product: @chat
// e2e-area: @agent
// A sandbox run whose output is longer than the model is shown: the answer says the output was cut and
// goes back for the tail. The code prints 20,000 lines and only its last line says whether it worked, so
// an answer from the head alone cannot know. It also writes to stderr, so stdout and stderr together pass
// the 8,000-character cap on a tool result (serversKit.ts fenceResult) as well as the sandbox's own clip.
// The prompt asks for the code to run as written: left to itself, a model may redirect to a file and
// tail it, which never meets a cut. Which way the last line goes depends on a hash, so the model
// cannot guess it from the code either: the answer has to quote the hash from the tail.
//
// @no-replay: the answer depends on a live model and a live sandbox. Preview-only: production refuses
// the flag override.
import { createHash } from 'node:crypto';
import { test, expect, type Page } from './helpers/test';
import { LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated } from './helpers/composer';
import { pinnedChatEntry } from './helpers/servedModel';
import { turnDone } from './helpers/turn';
import { openStepByStep } from './helpers/xray';
import { startChattingPastWelcome } from './helpers/welcome';

const SALT = 'batch-20000';
const HASH = createHash('sha256').update(SALT).digest('hex');
// The script's last line: an error naming the hash's first 8 characters when the hash is odd.
const LAST_LINE_IS_ERROR = BigInt(`0x${HASH}`) % 2n === 1n;
const HASH8 = HASH.slice(0, 8);

const PROMPT = [
	'Run this Python exactly as written with run_code, without redirecting its output, and tell me whether the job finished cleanly. If it did not, quote the error line.',
	'```python',
	'import hashlib, sys',
	`h = hashlib.sha256(b"${SALT}").hexdigest()`,
	'for i in range(20000):',
	'    print(f"row {i}: ok")',
	'    print(f"row {i}: slow disk", file=sys.stderr)',
	'print(f"ERROR: checksum {h[:8]} does not match" if int(h, 16) % 2 else "DONE: all rows ok")',
	'```'
].join('\n');

async function openComposer(page: Page): Promise<void> {
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
	// The sandbox is for signed-in accounts; a guest is offered none.
	await signInAsFreshUser(page);
	await page.goto(pinnedChatEntry(LARGE4_MODEL), { waitUntil: 'commit' });
	await composerHydrated(page);
	await page.getByLabel('Message AI Potluck').click({ timeout: 30_000 });
}

test(
	'a sandbox run longer than the model is shown: the answer says it was cut and reads the tail',
	{ tag: ['@preview-only', '@no-replay', '@live-model'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(240_000);
		expect(LAST_LINE_IS_ERROR, 'the salt must make the last line an error').toBe(true);
		await setFlagOverrides(context, baseURL!, { 'one-chat-sandbox': true });
		await openComposer(page);

		const composer = page.getByLabel('Message AI Potluck');
		await composer.fill(PROMPT);
		await composer.press('Enter');
		const reply = page.locator('[data-message-role="assistant"]').last();
		await expect(turnDone(reply), 'the turn never finished').toBeVisible({ timeout: 180_000 });
		const answer = (await reply.locator('.prose').allInnerTexts()).join('\n');
		await openStepByStep(page, reply, {
			disclosure: { timeout: 30_000 },
			tab: { timeout: 10_000 }
		});
		const trace = await page.locator('[data-xray-steps]').innerText();
		await page.keyboard.press('Escape');

		const sandboxCalls = trace.match(/\b(run_code|run_command|read_file) on sandbox\b/g) ?? [];
		expect(
			sandboxCalls.length,
			`the turn never went back for the tail; trace:\n${trace}`
		).toBeGreaterThan(1);
		expect(answer, `the answer does not quote the error from the last line:\n${answer}`).toContain(
			HASH8
		);
		expect(answer, `the answer does not say the output was cut:\n${answer}`).toMatch(
			/\b(cut|truncat\w*|clipped|too long|only (the )?first|not (all|the whole|the full))\b/i
		);
	}
);
