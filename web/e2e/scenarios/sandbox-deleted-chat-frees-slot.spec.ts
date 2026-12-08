// e2e-product: @chat
// e2e-area: @agent
// Deleting a chat gives back the sandbox it held. Disposable test accounts share two live sandboxes on a
// deployment (config/sandboxTiers.ts `testAccountsMaxLive`), the same limit a person's own tier sets. Two
// chats that just ran code fill it; once one of them is deleted, a third chat runs code at once rather
// than being told to wait out the deleted chat's idle window (db/deleteConversations.ts clears the
// deleted chat's run rows from the live count, mcp/sandboxAllowance.ts).
//
// @no-replay: the code runs in a live sandbox. e2e.yml's mock-model run leaves it out;
// no-replay-develop.yml runs it signed in against develop after each deploy and nightly.
// By hand: SCENARIO_BASE_URL=<a preview> pnpm test:e2e:scenarios <this file>.
// Preview-only: production refuses the override.
import { test, expect, type Page } from './helpers/test';
import { LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { composerHydrated } from './helpers/composer';
import { pinnedChatEntry } from './helpers/servedModel';
import { turnDone } from './helpers/turn';
import { openStepByStep } from './helpers/xray';
import { startChattingPastWelcome } from './helpers/welcome';
import { waitForSandboxPoolRoom } from './helpers/sandboxPool';

const PROMPT =
	'Run Python code to compute the sum of the squares of the integers from 1 to 100, and show me the output.';
/** What the sandbox says when the test accounts' live sandboxes are all taken (mcp/sandboxAllowance.ts). */
const POOL_FULL = 'Test accounts share';
/** The step-by-step line for a run_code call the sandbox ran. */
const RAN = 'run_code on sandbox: it ran';

async function codeInNewChat(page: Page): Promise<{ id: string; trace: string }> {
	await page.goto(pinnedChatEntry(LARGE4_MODEL), { waitUntil: 'commit' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await composer.fill(PROMPT);
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]{24}/, { timeout: 30_000 });
	const id = page.url().match(/\/conversation\/([a-f0-9]{24})/)![1];
	const reply = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(reply), 'the turn never finished').toBeVisible({ timeout: 150_000 });
	await openStepByStep(page, reply, { disclosure: { timeout: 30_000 }, tab: { timeout: 10_000 } });
	const steps = page.locator('[data-xray-steps]');
	await expect(steps.locator('[data-step-by-step]')).toBeVisible({ timeout: 10_000 });
	const trace = await steps.innerText();
	await page.keyboard.press('Escape');
	return { id, trace };
}

test(
	'a deleted chat gives back its sandbox: with both live sandboxes taken, deleting one lets a new chat run code at once',
	{ tag: ['@preview-only', '@no-replay'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(480_000);
		await setFlagOverrides(context, baseURL!, { 'one-chat-sandbox': true });
		const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
		await page.addLocatorHandler(welcomeDialog, async () => {
			await startChattingPastWelcome(welcomeDialog);
		});
		// The sandbox is for signed-in accounts; a guest is offered none.
		await signInAsFreshUser(page);

		const ids: string[] = [];
		const remove = (id: string) =>
			page.request.delete(`${baseURL}/conversation/${id}`, {
				headers: { origin: new URL(baseURL!).origin }
			});
		try {
			// The pool is shared with every test account. Wait for a free slot before each setup chat, so the
			// two of them fill it. The third chat must not wait: running at once is what this checks.
			for (const name of ['first', 'second']) {
				await waitForSandboxPoolRoom();
				const chat = await codeInNewChat(page);
				ids.push(chat.id);
				expect(chat.trace, `setup: the ${name} chat found the pool full`).not.toContain(POOL_FULL);
				expect(chat.trace, `setup: the ${name} chat did not run the code`).toContain(RAN);
			}

			const deleted = await remove(ids[0]);
			expect(deleted.ok(), `deleting the first chat answered ${deleted.status()}`).toBe(true);
			ids.shift();

			const third = await codeInNewChat(page);
			ids.push(third.id);
			expect(
				third.trace,
				'the deleted chat still held its sandbox: the pool was full'
			).not.toContain(POOL_FULL);
			expect(third.trace, 'the chat after the delete did not run the code').toContain(RAN);
		} finally {
			await Promise.all(ids.map((id) => remove(id).catch(() => undefined)));
		}
	}
);
