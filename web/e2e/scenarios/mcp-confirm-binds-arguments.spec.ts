// e2e-product: @chat
// e2e-area: @agent @settings
//
// A person allows one change through a connector tool, and the model then asks to run the same tool
// under the same call id with different arguments. The second call gets its own confirmation card that
// shows the new arguments; the person denies it, and the denied change never runs. A yes covers only the
// arguments the card showed.
//
// The model is aimock (e2e/mock-model/fixtures.json scripts the two calls under one id, `call_rebind1`),
// and the tool server is the in-app stub the `mcp_stub_server` fault adds (src/lib/chat/server/mcp/e2eStub.ts),
// whose set_setting answers "<name> changed from teal to <value>". Runs in mock-model-e2e.sh only, which
// hands this spec its fault token as MOCK_E2E_FAULT_TOKEN; @mock-only keeps every other run from collecting it.
import { test, expect, type Page } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { faultInjectionHeaders } from './helpers/faultInjection';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { turnDone } from './helpers/turn';

/** The prompt e2e/mock-model/fixtures.json answers with the two set_setting calls under one id. */
const PROMPT = 'Set my accent_color to orange with the stub tools, then to red.';

const MOCK_BASE = (process.env.OPENAI_BASE_URL ?? '').replace(/\/v1\/?$/, '');

/** Sends the stub's fault headers on the chat send and nothing else. */
async function stubOnSend(page: Page): Promise<void> {
	const headers = faultInjectionHeaders('mcp_stub_server', process.env.MOCK_E2E_FAULT_TOKEN);
	const origin = new URL(process.env.SCENARIO_BASE_URL ?? 'http://localhost').origin;
	await page.route(
		(url) => url.origin === origin && /\/conversation(\/[a-f0-9]+)?$/.test(url.pathname),
		(route) => route.continue({ headers: { ...route.request().headers(), ...headers } })
	);
}

/** The tool results aimock received, as text, from its request journal. */
async function toolResultsSeenByModel(page: Page): Promise<string[]> {
	expect(MOCK_BASE, `OPENAI_BASE_URL is not aimock on loopback: ${MOCK_BASE}`).toMatch(
		/^http:\/\/127\.0\.0\.1:\d+$/
	);
	const res = await page.request.get(`${MOCK_BASE}/__aimock/journal`);
	expect(res.ok(), `aimock's journal answered ${res.status()}`).toBe(true);
	const entries = (await res.json()) as {
		path?: string;
		body?: { messages?: { role?: string; content?: unknown }[] };
	}[];
	return entries
		.filter((e) => e.path?.endsWith('/chat/completions'))
		.flatMap((e) => e.body?.messages ?? [])
		.filter((m) => m.role === 'tool')
		.map((m) => JSON.stringify(m.content));
}

test(
	'a yes to a connector change covers only the arguments its card showed: the same call with new arguments asks again, and a no keeps it from running',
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
		// The cards are this app's confirmation markup (serversKit.ts writes the title and the arguments), read
		// from the page, not the model's wording.
		const cards = page.locator('[data-agent-confirm-card]');

		// First card: orange. The person allows it.
		const first = cards.nth(0);
		await expect(first, 'no confirmation card for the first change').toContainText(
			'run set_setting on stub',
			{ timeout: 90_000 }
		);
		await expect(first, 'the first card does not show the arguments it asks about').toContainText(
			'orange'
		);
		await first.getByRole('button', { name: 'Allow', exact: true }).click();
		await expect(first).toContainText('— Allowed.', { timeout: 15_000 });

		// Second card, same tool and same call id, new arguments: it shows red, not the orange that was allowed.
		const second = cards.nth(1);
		await expect(
			second,
			'the changed call ran on the earlier yes: no second confirmation card appeared'
		).toContainText('run set_setting on stub', { timeout: 60_000 });
		await expect(second, 'the second card does not show the changed arguments').toContainText(
			'red'
		);
		await second.getByRole('button', { name: 'Deny' }).click();
		await expect(second).toContainText('— Denied.', { timeout: 15_000 });

		await expect(turnDone(reply), 'the turn never finished after the second answer').toBeVisible({
			timeout: 90_000
		});
		const results = await toolResultsSeenByModel(page);
		expect(
			results.some((t) => t.includes('changed from teal to orange')),
			`the allowed change did not run: ${JSON.stringify(results).slice(0, 500)}`
		).toBe(true);
		expect(
			results.some((t) => t.includes('to red')),
			`the denied change reached the tool server: ${JSON.stringify(results).slice(0, 500)}`
		).toBe(false);
	}
);
