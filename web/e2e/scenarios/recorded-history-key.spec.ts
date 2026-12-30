// e2e-product: @chat
// e2e-area: @history
import { test, expect, type Page } from './helpers/test';
import postgres from 'postgres';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { sslFor } from './helpers/db';
import { installCannedReplies } from './helpers/faultInjection';
import { setFlagOverrides } from './helpers/flagOverride';
import { freshAccountWithHistoryKey } from './helpers/historyKey';
import { turnDone } from './helpers/turn';

// Before an encrypted chat is written, the public key in the file store is compared with the one
// recorded for its owner in Postgres (owner_public_keys). A person from before that table has no record:
// their earlier chat opens, and their next message is stored and records their key. When the two keys
// differ, the message is refused in words, comes back to the composer, and is not stored.
//
// @recorded-key: storage-local.yml runs it on a stack of its own, and it can be run against develop by
// that tag.
const DATABASE_URL = process.env.SCENARIO_DATABASE_URL;

async function finished(page: Page, answers: number): Promise<void> {
	const replies = page.locator('[data-message-role="assistant"]');
	await expect(replies).toHaveCount(answers, { timeout: 60_000 });
	await expect(turnDone(replies.last()), 'the turn never finished').toBeVisible({
		timeout: 120_000
	});
}

async function send(page: Page, text: string): Promise<void> {
	const composer = page.getByLabel('Message AI Potluck');
	await composer.click({ timeout: 30_000 });
	await composer.fill(text);
	await composer.press('Enter');
}

test(
	'a person with no recorded key opens their encrypted chat and continues it, and a key that is not theirs stops the next message with a plain reason',
	{ tag: ['@preview-only', '@recorded-key'] },
	async ({ page, context, baseURL }) => {
		expect(DATABASE_URL, 'SCENARIO_DATABASE_URL is unset').toBeTruthy();
		test.setTimeout(300_000);
		await setFlagOverrides(context, baseURL!, {
			'history-key-enrollment': true,
			'history-seal-writes': true
		});
		await installCannedReplies(page);
		await freshAccountWithHistoryKey(page);

		const first = `The spare key is with ${crypto.randomUUID().slice(0, 8)}`;
		const composer = page.getByLabel('Message AI Potluck');
		await composer.click({ timeout: 30_000 });
		await composer.fill(first);
		const id = await sendOpensConversation(page);
		await finished(page, 1);

		const sql = postgres(DATABASE_URL!, { ssl: sslFor(DATABASE_URL!), max: 1 });
		try {
			const [{ owner }] = await sql<{ owner: string }[]>`
				select 'users:' || user_id as owner from conversations where id = ${id}`;
			const recorded = async () =>
				(
					await sql<{ public_key: string }[]>`
						select public_key from owner_public_keys where owner = ${owner} and purpose = 'history'`
				).map((r) => r.public_key);
			const messages = async () =>
				(
					await sql<{ n: number }[]>`
						select jsonb_array_length(doc::jsonb->'messages') as n from conversations where id = ${id}`
				)[0].n;
			const [key, ...more] = await recorded();
			expect(key, 'turning encryption on recorded no key').toMatch(/^age1pq1/);
			expect(more).toHaveLength(0);

			// As a person from before the table: the key in the store, and no record of it.
			await sql`delete from owner_public_keys where owner = ${owner} and purpose = 'history'`;
			await page.reload({ waitUntil: 'load' });
			await composerHydrated(page);
			await expect(page.getByText(first).first(), 'the earlier chat did not open').toBeVisible({
				timeout: 30_000
			});
			await send(page, 'And the alarm code?');
			await finished(page, 2);
			expect(await recorded(), 'the next message did not record the key').toEqual([key]);

			// A record that is not the key in the store.
			const stored = await messages();
			await sql`update owner_public_keys set public_key = 'age1pq1another' where owner = ${owner} and purpose = 'history'`;
			const refused = 'Who else has a key?';
			await send(page, refused);
			await expect(
				page.getByText(
					"Your message wasn't sent or saved. Your chats are encrypted, and the key on this server isn't the one you set up."
				),
				'the refusal was not said in words'
			).toBeVisible({ timeout: 30_000 });
			await expect(composer, 'the refused message was lost').toHaveValue(refused);
			expect(await messages(), 'the refused message was stored').toBe(stored);

			await page.reload({ waitUntil: 'load' });
			await expect(
				page.getByText('And the alarm code?').first(),
				'the chat no longer opens'
			).toBeVisible({ timeout: 30_000 });
		} finally {
			await sql.end({ timeout: 5 });
		}
	}
);
