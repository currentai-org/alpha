// e2e-product: @chat
// e2e-area: @models
import { test, expect } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { warmupContext } from './helpers/warmup';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

// A paste longer than the prompt's size limit (100,000 characters of pasted and typed text together)
// is cut to fit. The model reads a note at the cut; the person has to be told too, under the answer,
// or they take an answer about the first part for one about the whole paste. The note is stamped on
// the message, so it has to be there again after a reload, which reads what the server persisted.
test('a paste cut to fit the prompt says under the answer how much of it the answer used, and still does after a reload', async ({
	page,
	context,
	baseURL
}) => {
	test.setTimeout(180_000);
	await setFlagOverrides(context, baseURL!, { multimodal: false });
	const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcomeDialog, async () => {
		await startChattingPastWelcome(welcomeDialog);
	});
	await page.goto(chatEntry(), { waitUntil: 'commit' });
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });

	const line =
		'This line is filler from a long shipping manifest, row after row of the same crates. ';
	const paste = line.repeat(Math.ceil(110_000 / line.length)).slice(0, 110_000);
	await composer.evaluate((el, text) => {
		const data = new DataTransfer();
		data.setData('text/plain', text);
		el.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
		);
	}, paste);
	await expect(
		page.getByText('Pasted Content').first(),
		'the long paste did not turn into a chip, so this test is not exercising the path it is named for'
	).toBeVisible({ timeout: 10_000 });

	await composer.fill('How many crates are in the manifest I pasted?');
	await composer.press('Enter');

	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 30_000 });
	const answer = page.locator('[data-message-role="assistant"]').last();
	await expect(
		turnDone(answer),
		'no finished answer to the over-long paste' + warmupContext()
	).toBeVisible({
		timeout: 120_000
	});

	const notice =
		/Your paste was too long for one message, so the answer used only its first [\d,]+ of [\d,]+ characters\./;
	await expect(
		page.getByText(notice),
		'the answer to a paste cut to fit the prompt did not say the paste was cut, so the person reads it as an answer about the whole paste'
	).toBeVisible();

	await page.reload({ waitUntil: 'commit' });
	await expect(
		page.getByText(notice),
		'after a reload the cut-paste note was gone, so it was never persisted with the message'
	).toBeVisible({ timeout: 30_000 });
});
