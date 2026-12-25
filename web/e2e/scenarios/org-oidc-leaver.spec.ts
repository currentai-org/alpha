// e2e-product: @chat
// e2e-area: @auth
import { test, expect, type Page } from './helpers/test';
import postgres from 'postgres';
import { sslFor } from './helpers/db';

// Offboarding someone who signs in with the organisation's own OIDC login: deactivating them at the provider
// refuses every new sign-in, but the session they already hold here keeps answering, because Alpha does not
// ask the provider again. The admin then blocks them on Admin → Members, and that session ends. The
// self-host README gives the same two steps. Block deletes every session row the person holds (Better Auth's
// banUser), and Alpha keeps no session in a cookie (no cookieCache in betterAuth.ts): each request reads the
// session from the database (getSession in auth.ts authenticateRequest), so the block ends the held session
// on its next request, which is what the last step below checks.
//
// @local-mock: the mock provider (mock-oidc/server.mjs) signs this test in as its own organisation person,
// `mock_org_sub`, and POST /mock/deactivate plays the organisation disabling that person.
const ORG_NAME = 'Example Org';
const MOCK_ORIGIN = (process.env.MOCK_OIDC_PROVIDER_URL ?? '').replace(/\/+$/, '');
const DATABASE_URL = process.env.SCENARIO_DATABASE_URL;

/** Gives an account the admin role, as ALPHA_ADMIN_EMAILS would at its next sign-in. */
async function makeAdmin(email: string): Promise<void> {
	const sql = postgres(DATABASE_URL!, { ssl: sslFor(DATABASE_URL!), max: 1 });
	try {
		await sql`update "user" set role = 'admin' where email = ${email}`;
	} finally {
		await sql.end({ timeout: 5 });
	}
}

async function sessionEmail(page: Page): Promise<string | null> {
	const res = await page.request.get('/chat/api/auth/get-session');
	expect(res.status(), `get-session answered ${await res.text()}`).toBe(200);
	return ((await res.json()) as { user?: { email?: string } } | null)?.user?.email ?? null;
}

/** Clicks the organisation's button and waits for its callback; returns the error the app landed with, if any. */
async function signInWithOrg(page: Page, baseURL: string): Promise<string | null> {
	await page.goto('/login', { waitUntil: 'load' });
	const callback = page.waitForResponse((r) => r.url().includes('/api/auth/callback/org-oidc'), {
		timeout: 60_000
	});
	const button = page.getByRole('button', { name: `Continue with ${ORG_NAME}` });
	// A click before hydration does nothing, so keep clicking until the sign-in request leaves.
	await expect(async () => {
		await Promise.all([
			page.waitForRequest((r) => r.url().endsWith('/api/auth/sign-in/social'), { timeout: 5_000 }),
			button.click({ timeout: 5_000 })
		]);
	}).toPass({ timeout: 75_000 });
	await callback;
	await page.waitForURL(
		(url) => url.origin === new URL(baseURL).origin && !url.pathname.includes('/callback/'),
		{ timeout: 30_000 }
	);
	return new URL(page.url()).searchParams.get('error');
}

test(
	"a leaver deactivated at the organisation's login is refused new sign-ins, and an admin's Block ends the session they hold",
	{ tag: '@local-mock' },
	async ({ page, browser, baseURL }) => {
		test.setTimeout(240_000);
		expect(MOCK_ORIGIN, 'MOCK_OIDC_PROVIDER_URL names the mock provider').not.toBe('');
		expect(DATABASE_URL, 'SCENARIO_DATABASE_URL reaches the app database').toBeTruthy();
		const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
		const sub = `mock-org-e2e-${tag}`;
		const email = `${sub}@example.org`;
		const asPerson = async (p: Page, who: string) =>
			p.context().route(
				(url) => `${url.origin}${url.pathname}` === `${MOCK_ORIGIN}/authorize`,
				async (route) => {
					const target = new URL(route.request().url());
					target.searchParams.set('mock_org_sub', who);
					await route.continue({ url: target.toString() });
				}
			);

		await asPerson(page, sub);
		expect(await signInWithOrg(page, baseURL!), `landed on ${page.url()}`).toBeNull();
		expect(await sessionEmail(page), 'signed in through the organisation login').toBe(email);

		const off = await page.request.post(`${MOCK_ORIGIN}/mock/deactivate?sub=${sub}`);
		expect(off.status(), 'the mock provider disabled the person').toBe(204);

		const second = await (await browser.newContext()).newPage();
		await asPerson(second, sub);
		await signInWithOrg(second, baseURL!);
		const fresh = await sessionEmail(second);
		console.log(
			`ORG LEAVER fresh sign-in after deactivation: ${fresh ? 'signed in' : 'refused'}, landed on ${new URL(second.url()).pathname}`
		);
		expect(fresh, `a fresh sign-in landed on ${second.url()} and holds no session`).toBeNull();

		const held = await sessionEmail(page);
		console.log(
			`ORG LEAVER session held before deactivation: ${held === email ? 'still live' : 'ended'}`
		);
		expect(held, 'deactivation at the provider leaves the held session live').toBe(email);

		// The admin, another person from the same organisation login, blocks the leaver on Admin → Members.
		const admin = await (await browser.newContext()).newPage();
		const adminSub = `mock-org-e2e-${tag}-admin`;
		await asPerson(admin, adminSub);
		expect(await signInWithOrg(admin, baseURL!), `admin landed on ${admin.url()}`).toBeNull();
		await makeAdmin(`${adminSub}@example.org`);
		await admin.goto('/admin/users', { waitUntil: 'load' });
		const block = admin.getByRole('button', { name: `Block ${email}` });
		await expect(block).toBeVisible({ timeout: 30_000 });
		// A click before hydration posts the form without enhance, which still blocks; either way the status shows.
		await block.click();
		await expect(admin.getByText(`Blocked ${email}.`)).toBeVisible({ timeout: 30_000 });

		const afterBlock = await sessionEmail(page);
		console.log(
			`ORG LEAVER session held after an admin's Block: ${afterBlock ? 'still live' : 'ended'}`
		);
		expect(afterBlock, "an admin's Block ends the held session").toBeNull();
		await admin.context().close();
		await second.context().close();
	}
);
