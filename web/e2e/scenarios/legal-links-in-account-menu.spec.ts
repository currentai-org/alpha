// e2e-product: @chat
// e2e-area: @settings
// The account menu is where a guest finds the privacy notice, the trust and safety policy and the
// terms of use (AccountMenu.svelte). Tagged @live, so live-suite.yml runs it against production and
// develop every four hours as a signed-out guest: a deployment that drops one of the three, or points
// one at a page that no longer answers, shows up without waiting for a pull request.
import { test, expect } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { accountMenuItem } from './helpers/accountMenu';

const LEGAL = [
	{ name: 'Privacy notice', path: '/privacy-notice' },
	{ name: 'Trust & safety', path: '/trust-and-safety' },
	{ name: 'Terms of use', path: '/terms-of-use' }
] as const;

test(
	'a guest finds the privacy notice, trust and safety, and terms of use in the account menu, and each page opens',
	{ tag: ['@live', '@needs-site'] },
	async ({ page }) => {
		await page.goto(chatEntry(), { waitUntil: 'load' });

		// One open menu holds all three; closing it between items races its exit animation.
		await accountMenuItem(page, LEGAL[0].name, { timeout: 30_000 });
		const hrefs: string[] = [];
		for (const { name, path } of LEGAL) {
			const item = page.getByRole('menuitem', { name });
			await expect(item, `the account menu has no "${name}" item`).toBeVisible({ timeout: 5_000 });
			const href = await item.getAttribute('href');
			expect(href, `the account menu's "${name}" item links nowhere`).toBeTruthy();
			expect(new URL(href!, page.url()).pathname, `"${name}" links to the wrong page`).toMatch(
				new RegExp(`${path}$`)
			);
			hrefs.push(href!);
		}
		// Each item links to this host, which redirects to the site host the legal pages live on; the
		// page a reader lands on must answer.
		for (const [i, href] of hrefs.entries()) {
			const res = await page.request.get(new URL(href, page.url()).toString());
			expect(
				res.status(),
				`"${LEGAL[i].name}" (${href}) ends at ${res.url()}, which answers ${res.status()}`
			).toBe(200);
		}
	}
);
