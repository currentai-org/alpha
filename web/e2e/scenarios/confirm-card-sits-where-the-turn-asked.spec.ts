// e2e-product: @chat
// e2e-area: @agent
//
// A person asks for a change through a connector tool. The model answers part of the question, stops at a
// confirmation card, and after the person allows it says what it did. (The part before the card is longer
// than a round's narration hold, NARRATION_HOLD_CHARS in loop/runTurnLoop.ts: a sentence or two before a
// call is a status and goes into the reasoning panel, not the answer.) The answer reads in that order: the
// text written before the card, the card with its decision, then the text written after it. It reads the
// same after a reload. The card sat below the whole answer, which read as if the approval came last.
//
// The model is aimock (e2e/mock-model/fixtures.json answers PROMPT with text and the set_setting call in one
// reply, then with the closing text), and the tool server is the in-app stub the `mcp_stub_server` fault
// adds (src/lib/chat/server/mcp/e2eStub.ts). Runs in mock-model-e2e.sh only, which hands this spec its fault
// token as MOCK_E2E_FAULT_TOKEN; @mock-only keeps every other run from collecting it.
import { test, expect, type Locator, type Page } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { faultInjectionHeaders } from './helpers/faultInjection';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { turnDone } from './helpers/turn';

/** The prompt e2e/mock-model/fixtures.json answers with text, then the card, then more text. */
const PROMPT = 'Set my accent_color to green with the stub tools and tell me before and after.';
const BEFORE =
	'Your accent color sets the tint of links, buttons and the focus ring across every page you open, and it is saved on your account, so it follows you to another browser once you sign in there. Green reads well on both the light and the dark theme, and it keeps enough contrast against the paper background for small text, which is the main thing to check before changing it. The change goes through the settings tool, which asks you first.';
const AFTER = 'accent_color is green now.';

/** Sends the stub's fault headers on the chat send and nothing else. */
async function stubOnSend(page: Page): Promise<void> {
	const headers = faultInjectionHeaders('mcp_stub_server', process.env.MOCK_E2E_FAULT_TOKEN);
	const origin = new URL(process.env.SCENARIO_BASE_URL ?? 'http://localhost').origin;
	await page.route(
		(url) => url.origin === origin && /\/conversation(\/[a-f0-9]+)?$/.test(url.pathname),
		(route) => route.continue({ headers: { ...route.request().headers(), ...headers } })
	);
}

/** The answer's text before the card, the card, and the text after it, top to bottom. */
async function expectCardBetween(reply: Locator, when: string): Promise<void> {
	const card = reply.locator('[data-agent-confirm-card]');
	await expect(card, `${when}: the answer has one card`).toHaveCount(1);
	await expect(card, `${when}: the card is decided`).toContainText('— Allowed.');
	const before = reply.getByText(BEFORE, { exact: true });
	const after = reply.getByText(AFTER, { exact: true });
	console.log(`DIAG ${when}: ${JSON.stringify(await reply.innerText())}`);
	await expect(before, `${when}: the text before the card is on the page`).toBeVisible();
	await expect(after, `${when}: the text after the card is on the page`).toBeVisible();
	const top = async (l: Locator) => (await l.boundingBox())!.y;
	const [b, c, a] = [await top(before), await top(card), await top(after)];
	expect(b, `${when}: the card sits above the text written before it`).toBeLessThan(c);
	expect(c, `${when}: the card sits below the text written after it`).toBeLessThan(a);
}

test(
	'an allowed card sits in the answer where the turn asked: the text before it, the card, then the text after it, live and after a reload',
	{ tag: ['@mock-model', '@mock-only'] },
	async ({ page, context, baseURL }) => {
		test.setTimeout(180_000);
		await signInAsFreshUser(page);
		await setFlagOverrides(context, baseURL!, { 'mcp-servers': true });
		await stubOnSend(page);

		await page.goto(chatEntry(), { waitUntil: 'commit' });
		const composer = page.getByLabel('Message AI Potluck');
		await expect(composer).toBeVisible({ timeout: 30_000 });
		await composerHydrated(page);
		await composer.fill(PROMPT);
		await sendOpensConversation(page, { timeout: 60_000 });
		const reply = page.locator('[data-message-role="assistant"]').last();

		// The card is this app's confirmation markup (serversKit.ts writes the title), not the model's wording.
		const card = page.locator('[data-agent-confirm-card]');
		await expect(card, 'no confirmation card for the change').toContainText(
			'run set_setting on stub',
			{
				timeout: 90_000
			}
		);
		await card.getByRole('button', { name: 'Allow' }).click();
		await expect(turnDone(reply), 'the turn never finished after the yes').toBeVisible({
			timeout: 90_000
		});
		await expectCardBetween(reply, 'live');

		await page.reload();
		await expectCardBetween(
			page.locator('[data-message-role="assistant"]').last(),
			'after a reload'
		);
	}
);
