// e2e-product: @chat
// e2e-area: @auth
import { test, expect, type Page } from './helpers/test';

// Someone their organisation deactivates at its own OIDC login must lose access here: a fresh sign-in through
// that login is refused, and the session they signed in with beforehand ends too. The second half does not
// hold yet (CUR-6155): the held session keeps answering, so the test is marked test.fail until it does. The
// `ORG LEAVER` lines print what each half did before any assertion on it.
//
// @local-mock: the mock provider (mock-oidc/server.mjs) signs this test in as its own organisation person,
// `mock_org_sub`, and POST /mock/deactivate plays the organisation disabling that person.
const ORG_NAME = 'Example Org';
const MOCK_ORIGIN = (process.env.MOCK_OIDC_PROVIDER_URL ?? '').replace(/\/+$/, '');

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
	"a person their organisation deactivates can't sign in again, and loses the session they hold",
	{ tag: '@local-mock' },
	async ({ page, browser, baseURL }) => {
		test.setTimeout(240_000);
		test.fail(
			true,
			'CUR-6155: a session held before deactivation at the organisation login still answers'
		);
		expect(MOCK_ORIGIN, 'MOCK_OIDC_PROVIDER_URL names the mock provider').not.toBe('');
		const sub = `mock-org-e2e-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
		const email = `${sub}@example.org`;
		const asThisPerson = async (p: Page) =>
			p.context().route(
				(url) => `${url.origin}${url.pathname}` === `${MOCK_ORIGIN}/authorize`,
				async (route) => {
					const target = new URL(route.request().url());
					target.searchParams.set('mock_org_sub', sub);
					await route.continue({ url: target.toString() });
				}
			);

		await asThisPerson(page);
		expect(await signInWithOrg(page, baseURL!), `landed on ${page.url()}`).toBeNull();
		expect(await sessionEmail(page), 'signed in through the organisation login').toBe(email);

		const off = await page.request.post(`${MOCK_ORIGIN}/mock/deactivate?sub=${sub}`);
		expect(off.status(), 'the mock provider disabled the person').toBe(204);

		const second = await (await browser.newContext()).newPage();
		await asThisPerson(second);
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
		expect(held, 'the session held before deactivation has ended').toBeNull();
		await second.context().close();
	}
);
