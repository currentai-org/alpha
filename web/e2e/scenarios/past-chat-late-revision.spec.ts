// e2e-product: @chat
// e2e-area: @settings
// Past-chat recall of a value revised late in a long chat. A fresh signed-in account with past-chat
// search on holds the recall eval's synthetic history (evals/past-chats-recall/corpus.ts, written for
// the eval, no real account's chats): ten 36-message chats whose opening states one value and whose
// 31st message changes it, among 64 other chats. A new chat asks for the final value. Keyword search
// returns the opening, so the answer is right only when the model reads on with read_chat_window, and
// the note under it must say past chats were used.
//
// @no-replay: the seeded chats get new ids every run, so no recorded answer can match. It runs live,
// signed in, in no-replay-develop.yml; for a k/n run it with RECALL_LIVE_ALL=1 and --repeat-each.
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { test, expect } from './helpers/test';
import { answerShapeEntry, chatPath } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { signInAsFreshUser } from './helpers/session';
import { freshTestEmail } from './helpers/signIn';
import { composerHydrated, sendOpensConversation } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';
import { sslFor } from './helpers/db';
import { QUESTIONS, buildCorpus, grade } from '../../evals/past-chats-recall/corpus';

// The develop run asks three of the ten, the ones a model most often answers from the opening, so it
// stays inside that job's 20-minute budget. RECALL_LIVE_ALL=1 asks all ten for a k/n.
const SAMPLE = new Set(['late-marathon', 'late-laptop', 'late-kitten']);
const late = QUESTIONS.filter(
	(x) => x.kind === 'late' && (process.env.RECALL_LIVE_ALL === '1' || SAMPLE.has(x.id))
);

for (const q of late) {
	test(
		`a late revision in a long earlier chat is what the answer gives: ${q.id}`,
		{ tag: ['@preview-only', '@no-replay', '@live-model'] },
		async ({ page, context, baseURL }) => {
			test.setTimeout(300_000);
			const databaseUrl = process.env.SCENARIO_DATABASE_URL;
			if (!databaseUrl)
				throw new Error(
					'SCENARIO_DATABASE_URL is not set — global-setup.ts should have caught this'
				);
			const welcomeDialog = page.getByRole('dialog', { name: 'Welcome to Alpha' });
			await page.addLocatorHandler(welcomeDialog, async () => {
				await startChattingPastWelcome(welcomeDialog);
			});
			await setFlagOverrides(context, baseURL!, { 'past-chat-search': true });
			const email = freshTestEmail();
			await signInAsFreshUser(page, email);

			// 1. Past-chat search on, as the person would switch it.
			await page.goto(chatPath('/settings/personalization'), { waitUntil: 'load' });
			const toggle = page.getByRole('switch', { name: 'Search my past chats' });
			await expect(toggle, 'Personalization offers no past-chat search switch').toBeVisible({
				timeout: 20_000
			});
			const saved = page.waitForResponse(
				(r) => r.request().method() === 'POST' && /\/settings\/?$/.test(new URL(r.url()).pathname),
				{ timeout: 15_000 }
			);
			// A click that lands before the page hydrates does nothing: the server-rendered switch has no
			// handler yet. Click again until it flips; the guard keeps a slow flip from being undone.
			await expect(async () => {
				if (!(await toggle.isChecked())) await toggle.click();
				await expect(toggle).toBeChecked({ timeout: 2_000 });
			}, 'the past-chat search switch never turned on').toPass({ timeout: 20_000 });
			expect((await saved).ok(), 'the switch did not save').toBe(true);

			// 2. The synthetic history, written as this account's own chats.
			const sql = postgres(databaseUrl, { ssl: sslFor(databaseUrl), max: 1 });
			const seeded: string[] = [];
			try {
				const [shadow] = await sql<{ id: string }[]>`
					select id from users where doc->>'email' = ${email} limit 1
				`;
				expect(shadow, 'sign-in created no shadow users row to own the chats').toBeTruthy();
				for (const chat of buildCorpus(new Date())) {
					const id = randomUUID().replaceAll('-', '').slice(0, 24);
					const at = chat.updatedAt.toISOString();
					// The app reads a conversation back from `doc` alone (db/docStore.ts `reconstruct`), the
					// columns serve only filters and sorts. So the doc carries its owner and dates too, encoded
					// as `toStorage` writes them: a date as { $dt }, an id as { $oid }. A plain string date
					// reaches the sidebar as no Date, and its grouping by `updatedAt` takes the page down.
					const stamp = { $dt: at };
					const doc = {
						userId: { $oid: shadow.id },
						title: chat.title,
						model: 'mistral-medium-2604',
						createdAt: stamp,
						updatedAt: stamp,
						messages: chat.messages.map((m) => ({
							id: randomUUID(),
							from: m.from,
							content: m.content,
							createdAt: stamp,
							updatedAt: stamp
						}))
					};
					await sql`
						insert into conversations (id, user_id, created_at, updated_at, doc)
						values (${id}, ${shadow.id}, ${at}, ${at}, ${sql.json(doc)})
					`;
					seeded.push(id);
				}

				// The turn reads the switch from this row. Checked here, so a switch that did not stick fails
				// as that, not as a model that never searched.
				const [row] = await sql<{ enabled: boolean | null }[]>`
					select (doc->>'searchPastChats')::boolean as enabled from settings where user_id = ${shadow.id}
				`;
				expect(row?.enabled, 'the saved settings do not have past-chat search on').toBe(true);

				// 3. A new chat asks for the value the long chat ended on.
				await page.goto(answerShapeEntry(), { waitUntil: 'load' });
				const composer = page.getByLabel('Message AI Potluck');
				await composerHydrated(page);
				await composer.click({ timeout: 30_000 });
				await composer.fill(q.question);
				await sendOpensConversation(page);
				const answer = page.locator('[data-message-role="assistant"]').last();
				await expect(turnDone(answer), 'the chat never finished its answer').toBeVisible({
					timeout: 150_000
				});
				const text = (await answer.innerText()).trim();
				expect(
					grade(q, text),
					`the answer does not give the revised value (${q.gold.flat().join(' / ')}): ${text.slice(0, 300)}`
				).toBe(true);
				await expect(
					answer.getByTestId('past-chats-note'),
					'the answer has no note saying it used past chats'
				).toBeVisible();
			} finally {
				if (seeded.length) await sql`delete from conversations where id in ${sql(seeded)}`;
				await sql.end();
			}
		}
	);
}
