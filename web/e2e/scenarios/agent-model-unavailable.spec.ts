// e2e-product: @chat
// e2e-area: @agent
import { test, expect, type Locator } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { turnDone } from './helpers/turn';
import { agentOption, openAgentTools } from './helpers/agentTool';
import { startChattingPastWelcome } from './helpers/welcome';

// When the model gateway fails every attempt, agent-service ends the task FAILED with
// `failure: "model_unavailable"` and its raw reason in `error`. The person should read a plain sentence
// saying the model didn't answer, never the service's own error text. The stand-in's `model_down` knob
// sends exactly that done frame, with "RuntimeError" in its `error`.
//
// @preview-only: reaches the agent control by forcing `agent-mode` through the override cookie, and
// asks the in-process stand-in for a knob, neither of which production wires.

const MODEL_DOWN_TEXT =
	"The model didn't answer, so this task stopped. Nothing was changed. Try again in a few minutes.";

/** The answer's text without the reasoning panel and the other blocks a copy leaves out. */
function answerProse(answer: Locator): Promise<string> {
	return answer.evaluate((el) => {
		const copy = el.cloneNode(true) as HTMLElement;
		copy.querySelectorAll('[data-exclude-from-copy]').forEach((n) => n.remove());
		return copy.textContent ?? '';
	});
}

test(
	'an agent task whose model never answered says so in plain words, without the raw error',
	{ tag: ['@preview-only', '@agent-knob:model_down'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(120_000);

		const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
		await page.addLocatorHandler(welcomeDialog, async () => {
			await startChattingPastWelcome(welcomeDialog);
		});
		await setFlagOverrides(context, baseURL!, { 'agent-mode': true });
		await signInAsFreshUser(page);
		await page.goto(chatEntry(), { waitUntil: 'commit' });
		const composer = page.getByLabel('Message AI Potluck');
		await composer.click({ timeout: 30_000 });

		await openAgentTools(page, { timeout: 15_000 });
		await agentOption(page, 'On').click();
		await expect(agentOption(page, 'On')).toHaveAttribute('aria-checked', 'true', {
			timeout: 10_000
		});
		await page.keyboard.press('Escape');

		await composer.fill('Write a short shopping list for a street party to a file.');
		await composer.press('Enter');
		await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 30_000 });

		const answer = page.locator('[data-message-role="assistant"]').last();
		await expect(turnDone(answer), 'the failed agent turn never finished').toBeVisible({
			timeout: 90_000
		});
		// The sentence is our own fixed copy (the stand-in runs no model), read from the answer with the
		// reasoning panel left out, since the raw error is allowed there and nowhere else.
		await expect
			.poll(() => answerProse(answer), { message: 'the model-unavailable sentence never showed' })
			.toContain(MODEL_DOWN_TEXT);
		const prose = await answerProse(answer);
		expect(prose, "the answer carries the agent service's raw error text").not.toContain(
			'RuntimeError'
		);
		expect(prose).not.toContain('model gateway unavailable');
	}
);
