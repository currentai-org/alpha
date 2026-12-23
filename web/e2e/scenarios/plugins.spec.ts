// e2e-product: @chat
// e2e-area: @agent @settings
//
// Settings → Plugins. A signed-in person browses the catalog, reads what a plugin asks for, installs it,
// uses what it added in a chat and uninstalls it. The skill plugin's instructions reach the model and the
// answer says which plugin they came from. A connector plugin says it isn't signed in until the person
// signs in through Connectors' own flow and comes back to the plugin, and a plugin's tool that can change something still waits for the
// person's yes. Uninstalling leaves a server the person added themselves.
//
// The catalog is a small sample in the format real ones use, an index and a file per plugin
// (e2e/local/plugin-catalog.mjs), and its test connectors' servers are answered inside the app under a fault, as in mcp-oauth-connect.spec.ts. It runs in
// mock-model-e2e.sh only, which serves the catalog and holds the fault token.
import type { Page } from '@playwright/test';
import { test, expect } from './helpers/test';
import { chatEntry, chatPath } from './helpers/chatEntry';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { faultInjectionHeaders, type FaultInjectionName } from './helpers/faultInjection';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

const TAGS = { tag: ['@root', '@mock-model', '@mock-only'] };

async function start(page: Page, baseURL: string) {
	const welcome = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcome, () => startChattingPastWelcome(welcome));
	await setFlagOverrides(page.context(), baseURL, {
		plugins: true,
		skills: true,
		'mcp-servers': true
	});
	await signInAsFreshUser(page);
}

/** Sends `fault` on this app's requests, which answers the test connectors in-process. */
async function stubServers(page: Page, fault: FaultInjectionName) {
	const origin = new URL(process.env.SCENARIO_BASE_URL ?? 'http://localhost').origin;
	const headers = faultInjectionHeaders(fault, process.env.MOCK_E2E_FAULT_TOKEN);
	await page.route(
		(url) => url.origin === origin && !/\/connectors\/mcp\/[^/]+\/connect$/.test(url.pathname),
		(route) => route.continue({ headers: { ...route.request().headers(), ...headers } })
	);
	return headers;
}

async function openPlugin(page: Page, name: string) {
	await page.goto(chatPath(`/settings/plugins?q=${encodeURIComponent(name)}`), {
		waitUntil: 'load'
	});
	await page.getByTestId('plugin').getByRole('link', { name, exact: true }).click();
	await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
}

/** Presses Get wherever the page shows it, reads the review, and agrees to it. */
async function get(page: Page, name: string) {
	const dialog = page.getByTestId('plugin-install-dialog');
	await expect(async () => {
		await page
			.getByRole('button', { name: `Get ${name}`, exact: true })
			.first()
			.click({ timeout: 2_000 });
		await expect(dialog).toBeVisible({ timeout: 5_000 });
	}, 'Get never opened the permission review').toPass({ timeout: 30_000 });
	await shot(page, `permissions-${name}`);
	await dialog.getByRole('button', { name: 'Allow and install' }).click();
	await expect(dialog).toBeHidden({ timeout: 15_000 });
}

async function install(page: Page, name: string) {
	await openPlugin(page, name);
	await shot(page, `detail-${name}`);
	await get(page, name);
	await expect(page.getByTestId('plugin-status')).toContainText('Installed', { timeout: 15_000 });
	await shot(page, `installed-${name}`);
}

async function uninstall(page: Page, name: string) {
	await openPlugin(page, name);
	const dialog = page.getByTestId('plugin-uninstall-dialog');
	await expect(async () => {
		await page
			.getByRole('button', { name: 'Uninstall', exact: true })
			.first()
			.click({ timeout: 2_000 });
		await expect(dialog).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 30_000 });
	await shot(page, `uninstall-${name}`);
	await dialog.getByRole('button', { name: 'Uninstall' }).click();
	await expect(page.getByTestId('plugin-status')).toHaveText('Not installed', { timeout: 15_000 });
}

async function send(page: Page, text: string) {
	await page.goto(chatEntry(), { waitUntil: 'load' });
	await composerHydrated(page);
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await composer.fill(text);
	await sendOpensConversation(page);
	return page.locator('[data-message-role="assistant"]').last();
}

async function shot(page: Page, name: string) {
	await test.info().attach(name, {
		body: await page.screenshot({ animations: 'disabled' }),
		contentType: 'image/png'
	});
}

test(
	'a plugin with a skill is found, reviewed, installed, used in a chat and uninstalled',
	TAGS,
	async ({ page, baseURL }) => {
		test.setTimeout(240_000);
		await start(page, baseURL!);
		await page.goto(chatPath('/settings'), { waitUntil: 'load' });
		await page.getByRole('link', { name: 'Plugins' }).first().click();
		await expect(page.getByTestId('plugins-hero')).toContainText('Research Kitchen', {
			timeout: 20_000
		});
		await expect(page.getByTestId('plugin-shelf')).toHaveCount(3);
		await shot(page, 'browse');
		const skipped = page.getByTestId('plugins-skipped');
		await expect(async () => {
			await skipped.getByRole('button').click({ timeout: 2_000 });
			await expect(skipped, 'a plugin that breaks a rule is not named').toContainText(
				'undeclared',
				{ timeout: 2_000 }
			);
		}).toPass({ timeout: 30_000 });
		await page.getByLabel('Search plugins').fill('non-profit');
		await expect(page.getByTestId('plugin')).toHaveCount(1);
		await expect(page, 'the address does not hold the search').toHaveURL(/q=non-profit/);

		await install(page, 'Grant Writer');
		const answer = await send(page, '/grant-proposal Draft a letter for our river cleanup');
		await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({
			timeout: 90_000
		});
		await expect(answer, 'the skill never reached the model').toContainText('[NEEDS INPUT]');
		await expect(answer.getByTestId('skill-note')).toContainText(
			'the /grant-proposal skill from the Grant Writer plugin'
		);
		await answer.getByTestId('skill-note').getByRole('button').click();
		await shot(page, 'skill-in-chat');
		await page.reload({ waitUntil: 'load' });
		await expect(page.getByTestId('skill-note'), 'the note is gone after a reload').toBeVisible({
			timeout: 30_000
		});

		await uninstall(page, 'Grant Writer');
		await page.goto(chatPath('/settings/skills'), { waitUntil: 'load' });
		await expect(page.getByTestId('skills-empty')).toBeVisible();
	}
);

test(
	'a connector plugin waits for a sign-in, works in a chat after it, and uninstalls without touching a server the person added',
	TAGS,
	async ({ page, baseURL }) => {
		test.setTimeout(240_000);
		await start(page, baseURL!);
		const headers = await stubServers(page, 'mcp_oauth_stub');

		// The starter catalog's own connector: installed, and plainly not signed in. Nothing here reaches Notion.
		await install(page, 'Notion');
		await expect(page.getByTestId('plugin-status')).toHaveText('Installed · not signed in');
		await uninstall(page, 'Notion');

		await install(page, 'Team Notes');
		await expect(page.getByTestId('plugin-status')).toHaveText('Installed · not signed in');

		// The connect route's hop to the consent screen is answered here, as in mcp-oauth-connect.spec.ts: the
		// spec plays the provider and sends the person back with the code the stand-in takes.
		let back: string | undefined;
		await page.route(
			(url) => /\/connectors\/mcp\/[^/]+\/connect$/.test(url.pathname),
			async (route) => {
				const res = await route.fetch({
					headers: { ...route.request().headers(), ...headers },
					maxRedirects: 0
				});
				const consent = new URL(res.headers()['location'] ?? 'about:blank');
				const next = new URL(consent.searchParams.get('redirect_uri') ?? '');
				next.searchParams.set('code', consent.searchParams.get('code_challenge') ?? '');
				next.searchParams.set('state', consent.searchParams.get('state') ?? '');
				const kept = { ...res.headers() };
				delete kept['location'];
				await route.fulfill({ response: res, status: 200, headers: kept, body: 'consent' });
				back = next.href;
			}
		);
		await page.getByRole('link', { name: 'Sign in to Team Notes' }).first().click();
		await expect
			.poll(() => back, { message: 'signing in never reached the consent screen', timeout: 30_000 })
			.toBeTruthy();
		await page.waitForURL(/\/connect$/, { waitUntil: 'load' });
		await page.goto(back!, { waitUntil: 'load' });
		await expect(page, 'signing in did not return to the plugin').toHaveURL(
			/\/settings\/plugins\/team-notes\?mcp=connected/,
			{ timeout: 30_000 }
		);
		await expect(page.getByTestId('plugin-note')).toContainText('ready to use');
		await expect(page.getByTestId('plugin-status')).toHaveText('Installed');
		await page.goto(chatPath('/settings/connectors'), { waitUntil: 'load' });
		const added = page.locator('[data-connector="team-notes"]');
		await expect(added.locator('[data-connector-status="connected"]')).toContainText('1 tool', {
			timeout: 30_000
		});
		await expect(added.locator('[data-connector-plugin="team-notes"]')).toContainText(
			'Added by the Team Notes plugin'
		);
		await shot(page, 'connector-signed-in');
		await openPlugin(page, 'Team Notes');
		await expect(page.getByTestId('plugin-status')).toHaveText('Installed');

		const answer = await send(page, 'Where does Team Notes say the shed key is?');
		await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({
			timeout: 90_000
		});
		await expect(answer, 'the tool never ran').toContainText('under the blue pot');
		await shot(page, 'connector-in-chat');

		// A server of the person's own at the same address stays when the plugin goes.
		await page.goto(chatPath('/settings/connectors'), { waitUntil: 'load' });
		const form = page.getByTestId('connector-add-form');
		await form.getByLabel('Name').fill('my-notes');
		await form.getByLabel('Server URL').fill('https://mcp-oauth.e2e.invalid/mcp');
		back = undefined;
		await form.getByRole('button', { name: 'Add server' }).click();
		await expect.poll(() => back, { timeout: 30_000 }).toBeTruthy();
		await page.waitForURL(/\/connect$/, { waitUntil: 'load' });
		await uninstall(page, 'Team Notes');
		await page.goto(chatPath('/settings/connectors'), { waitUntil: 'load' });
		await expect(page.locator('[data-connector="my-notes"]')).toBeVisible({ timeout: 30_000 });
		await expect(added).toHaveCount(0);
	}
);

test(
	"a plugin's tool that can change something waits for the person's yes",
	TAGS,
	async ({ page, baseURL }) => {
		test.setTimeout(180_000);
		await start(page, baseURL!);
		await stubServers(page, 'mcp_stub_server');
		await install(page, 'Test Settings');
		const answer = await send(page, 'Set my accent_color to orange with Test Settings');
		await expect(
			answer.getByText(/This turn wants to: run set_setting on test-settings/)
		).toBeVisible({ timeout: 90_000 });
		await expect(turnDone(answer), 'the turn finished before the person answered').toBeHidden();
		await shot(page, 'approval-card');
		await answer.getByRole('button', { name: 'Allow', exact: true }).click();
		await expect(turnDone(answer)).toBeVisible({ timeout: 90_000 });
		await uninstall(page, 'Test Settings');
	}
);

test(
	'the storefront installs from a card, lists what still needs the person, and keeps a plugin it can not vouch for from being installed',
	TAGS,
	async ({ page, baseURL }) => {
		test.setTimeout(180_000);
		await start(page, baseURL!);
		await page.goto(chatPath('/settings/plugins?category=data'), { waitUntil: 'load' });
		await expect(page.getByTestId('plugins-count')).toHaveText('4 plugins');

		// A service that takes a token: installed from its card, and the card then asks for the token.
		await get(page, 'Ledger Desk');
		const card = page.locator('[data-testid="plugin"][data-plugin-id="ledger-desk"]');
		await card.getByRole('link', { name: 'Add token: Ledger Desk' }).click();
		await expect(page.getByLabel('Ledger Desk token')).toBeVisible();
		await shot(page, 'token');

		// Several skills from one plugin, each opening a chat with its name typed and nothing sent.
		await install(page, 'Research Kitchen');
		// Whoever wrote the skills stays credited, with the licence, once they are installed.
		const credit = page.getByTestId('plugin-credit');
		await expect(credit).toContainText('Skill text by Research Kitchen');
		const licence = await page.request.get(
			(await credit.getByRole('link', { name: 'Read the licence' }).getAttribute('href'))!
		);
		expect(licence.headers()['content-type']).toBe('text/plain; charset=utf-8');
		expect(await licence.text()).toContain('Sample licence');

		await page.getByRole('link', { name: 'Use /check-claims in a new chat' }).click();
		await composerHydrated(page);
		// A first visit's welcome dialog closes inside this wait, which can take it most of 10 seconds.
		await expect(page.getByLabel('Message AI Potluck')).toHaveValue(/^\/check-claims/, {
			timeout: 30_000
		});

		await page.goto(chatPath('/settings/plugins?view=installed'), { waitUntil: 'load' });
		await expect(page.getByTestId('installed-needs-you')).toContainText('Ledger Desk');
		await expect(page.getByTestId('installed-ready')).toContainText('Research Kitchen');
		await shot(page, 'installed');

		await openPlugin(page, 'Case Files');
		await expect(page.getByTestId('plugin-sign-in-blocked')).toContainText('may not work');
		await openPlugin(page, 'Swapped');
		await expect(page.getByTestId('plugin-error')).toContainText('the one its catalog lists');
		await expect(page.getByRole('button', { name: /^Get Swapped/ })).toHaveCount(0);
		await shot(page, 'swapped');
	}
);
