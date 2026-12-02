// e2e-product: @chat
// e2e-area: @auth @settings
// After Delete account, the receipt says the account and its sign-in methods are gone. The account page
// behind it still held that account (its email, its session, the sidebar's name) until Done navigated
// away, so for as long as the receipt was open the screen contradicted it. The check is what a person
// sees: the pixels where the email was are one flat surface, with no text left to read.
import sharp from 'sharp';
import { test, expect } from './helpers/test';
import { signInAsFreshUser } from './helpers/session';
import { freshTestEmail } from './helpers/signIn';

test.use({ viewport: { width: 1280, height: 800 } });

test(
	"a deleted account's email is not readable behind the receipt that says it is gone",
	{ tag: ['@preview-only', '@A3', '@mock-model'] },
	async ({ page }) => {
		test.setTimeout(120_000);
		const email = freshTestEmail();
		await signInAsFreshUser(page, email);
		await page.goto('/settings/account', { waitUntil: 'commit' });

		const shown = page.getByText(email).first();
		await expect(shown, 'the account page names the signed-in email').toBeVisible({
			timeout: 30_000
		});
		const box = await shown.boundingBox();
		expect(box, 'the email has a place on screen to check').toBeTruthy();

		await page
			.getByRole('button', { name: 'Delete your account, conversations, and sign-in methods' })
			.click({ timeout: 30_000 });
		await page.getByLabel('Type DELETE to confirm').fill('DELETE');
		await page.getByRole('button', { name: 'Delete account', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Your data has been cleared' })).toBeVisible({
			timeout: 60_000
		});
		// Past the backdrop's fade-in.
		await page.waitForTimeout(400);

		const shot = await page.screenshot({ clip: box! });
		const { channels } = await sharp(shot).stats();
		const spread = Math.max(...channels.slice(0, 3).map((c) => c.stdev));
		expect(
			spread,
			`where the email was, the screen must be one surface (channel spread ${spread.toFixed(1)}); text leaves a spread well above 10`
		).toBeLessThan(4);
	}
);
