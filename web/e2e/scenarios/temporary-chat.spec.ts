// e2e-product: @chat
// e2e-area: @history
// A temporary chat: a signed-in member turns it on from the landing, gets an answer, and the chat
// stays out of the side rail. Leaving the page deletes it, so its address answers 404 afterwards.
//
// @no-replay: the promise is that the live server deletes the chat, which a recorded answer cannot show.
// It runs signed in after each develop deploy in no-replay-develop.yml.
import { test, expect } from './helpers/test';
import { chatEntry, chatPath } from './helpers/chatEntry';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { signInAsFreshUser } from './helpers/session';
import { railLink } from './helpers/sideRail';
import { turnDone } from './helpers/turn';

test.use({ viewport: { width: 1280, height: 800 } });

test(
	'a temporary chat answers, stays out of the side rail, and is deleted when the member leaves it',
	{ tag: ['@preview-only', '@no-replay'] },
	async ({ page }) => {
		test.setTimeout(180_000);
		await signInAsFreshUser(page);
		await page.goto(chatEntry(), { waitUntil: 'load' });
		await composerHydrated(page);

		const toggle = page.getByTestId('temporary-chat-toggle');
		await toggle.click();
		await expect(toggle).toHaveAttribute('aria-pressed', 'true');
		await expect(page.getByTestId('temporary-chat-line')).toContainText(
			'deleted when you leave it'
		);

		await page.getByLabel('Message AI Potluck').fill('Name one primary colour, in one word.');
		const id = await sendOpensConversation(page);

		const answer = page.locator('[data-message-role="assistant"]').first();
		await expect(turnDone(answer), 'the temporary chat never answered').toBeVisible({
			timeout: 90_000
		});
		await expect(page.getByTestId('temporary-chat-line')).toBeVisible();
		await expect(railLink(page, id), 'the temporary chat is listed in the side rail').toHaveCount(
			0
		);

		// The member leaves; the page's keepalive DELETE removes the chat.
		await page.goto(chatEntry(), { waitUntil: 'load' });
		await expect
			.poll(
				async () => (await page.request.get(chatPath(`/api/v2/conversations/${id}`))).status(),
				{
					message: 'the temporary chat still exists after the member left it',
					timeout: 20_000
				}
			)
			.toBe(404);
	}
);
