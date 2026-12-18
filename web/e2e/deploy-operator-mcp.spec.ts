// An admin changes the deployment's own MCP servers in /admin and a guest's next turn follows, with no restart.
// Run by .github/deploy-operator-mcp-smoke.sh on deploy/compose.yaml, whose fresh database MCP_SERVERS seeds with
// one server: the stack's Datasette, served over https by a proxy (.github/deploy-operator-mcp.compose.yaml) and
// marked for guests. aimock is the model; its fixture for the tree question calls datasette__execute_sql and
// answers only from a result holding the value, so the X-ray steps show whether a guest's turn was offered the tool.
//
//   1. /admin lists the seeded server, so MCP_SERVERS seeded the fresh database;
//   2. a signed-in editor's remove is refused with 403;
//   3. a guest's question runs the query;
//   4. the admin removes the server, and the next guest question runs none;
//   5. the admin's add of the same URL is refused, since it resolves to the stack's 10.0.0.0/8 network and /admin
//      adds only a server at a public address; the next guest question still runs none.
//
// Environment: SELFHOST_BASE_URL (default http://localhost:3000), SELFHOST_DIR (deploy/, for the psql that
// reads sign-in codes and sets roles), OPERATOR_MCP_URL (the proxy's URL as web reaches it).
import { test, expect, type Browser, type Page } from '@playwright/test';
import { dismissWelcome, psql, signInByEmailCode } from './selfhost-stack';
import { turnDone } from './scenarios/helpers/turn';

const BASE = process.env.SELFHOST_BASE_URL ?? 'http://localhost:3000';
const SERVER_URL = process.env.OPERATOR_MCP_URL ?? 'https://mcp-tls:8443/-/mcp';
const QUESTION = 'Which tree was planted on Quillfeather Lane in 2019?';
const VALUE = 'Sorbus torminalis';
// The step the app records for a Datasette query that answered (messages/en.json, message_mcpWhatOk).
const QUERY_RAN = 'execute_sql on datasette: it ran';

/** A signed-in page whose account holds `role`. */
async function staff(browser: Browser, role: 'admin' | 'editor'): Promise<Page> {
	const page = await (await browser.newContext({ baseURL: BASE })).newPage();
	const email = `${role}-${Date.now()}@example.org`;
	await signInByEmailCode(page.request, BASE, email);
	psql('alpha', `update "user" set role = '${role}' where email = '${email}';`);
	return page;
}

/** A guest (a fresh context, never signed in) asks the tree question; returns the X-ray step-by-step text. */
async function guestAsks(browser: Browser): Promise<string> {
	const page = await (await browser.newContext({ baseURL: BASE })).newPage();
	await dismissWelcome(page);
	await page.goto('/', { waitUntil: 'commit' });
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 60_000 });
	await composer.fill(QUESTION);
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
	const reply = page.locator('[data-message-role="assistant"]').last();
	await expect(turnDone(reply), 'the turn never finished').toBeVisible({ timeout: 150_000 });
	const pill = page.getByRole('button', { name: /^X-ray — see what happened/ });
	if ((await pill.getAttribute('aria-expanded', { timeout: 15_000 })) !== 'true')
		await pill.click({ timeout: 15_000 });
	await page.getByRole('tab', { name: 'Step by step' }).click({ timeout: 10_000 });
	const steps = page.locator('[data-xray-steps]');
	await expect(steps.locator('[data-step-by-step]')).toBeVisible({ timeout: 10_000 });
	const text = await steps.innerText();
	await page.context().close();
	return text;
}

test("an admin removes an MCP server for everyone in /admin, can't add one on a private network, and a guest's next turn follows", async ({
	browser
}) => {
	const admin = await staff(browser, 'admin');
	await admin.goto('/admin/mcp');
	const seeded = admin.locator('[data-mcp-server="datasette"]');
	await expect(seeded, 'MCP_SERVERS did not seed the fresh database').toBeVisible({
		timeout: 30_000
	});
	await expect(seeded).toContainText('Guests too');

	const editor = await staff(browser, 'editor');
	const refused = await editor.request.post('/admin/mcp?/remove', {
		headers: { Origin: BASE, 'x-sveltekit-action': 'true' },
		form: { name: 'datasette', editedAt: '' }
	});
	expect(refused.status(), "an editor's remove was not refused").toBe(403);

	expect(await guestAsks(browser), 'the seeded server was not offered to a guest').toContain(
		QUERY_RAN
	);

	await admin.reload();
	await admin.getByRole('button', { name: 'Remove datasette' }).click();
	await expect(admin.getByRole('status')).toContainText('Removed datasette');
	const afterRemove = await guestAsks(browser);
	expect(afterRemove, 'a removed server still ran on the next guest turn').not.toContain(QUERY_RAN);
	expect(afterRemove).not.toContain(VALUE);

	await admin.reload();
	await admin.getByLabel(/^Name/).fill('datasette');
	await admin.getByLabel('URL').fill(SERVER_URL);
	await admin.getByLabel('Offer its tools to guests too').check();
	await admin.getByRole('button', { name: 'Add server' }).click();
	await expect(admin.getByRole('alert')).toContainText('at a public address', { timeout: 15_000 });
	await expect(admin.locator('[data-mcp-server="datasette"]')).toHaveCount(0);
	const afterRefusedAdd = await guestAsks(browser);
	expect(afterRefusedAdd, 'a server refused in /admin ran on the next guest turn').not.toContain(
		QUERY_RAN
	);
});
