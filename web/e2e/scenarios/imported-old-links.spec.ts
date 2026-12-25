// e2e-product: @chat
// e2e-area: @history
// A person whose old chat app was replaced by Alpha follows a bookmark to an old chat address and lands on
// the conversation it became; nobody else, signed in or out, learns anything from the same address, and an
// old share address the import did not write is a plain not-found page.
//
// Every import records what each chat id became, per owner (openWebUiImport/oldLinks.ts), and an Open
// WebUI install's import needs the operator's CLI, which a preview cannot run. So the account page's
// Claude import seeds the chat here, through the same importer and the same map; its chat id stands in
// for an Open WebUI one at `/c/<id>`. The positive `/s/<share id>` case needs an imported share, which
// only an install's import writes: owui-real.spec.ts opens one against a real Open WebUI. Sealing is
// forced off so the import needs no history key; what is checked is where each address goes.
import { test, expect } from './helpers/test';
import { setFlagOverrides } from './helpers/flagOverride';
import { freshTestEmail } from './helpers/signIn';
import { signInAsFreshUser } from './helpers/session';
import { chatPath, CONVERSATION_URL } from './helpers/chatEntry';
import { claudeFixture } from '../../src/lib/chat/shared/openWebUiImport/claudeFixture';
import type { BrowserContext, Page } from '@playwright/test';

const FLAGS = { 'claude-import': true, 'share-links': true, 'history-seal-writes': false };
// The fixture's branched conversation, as the importer keys it (readClaudeExport.ts CLAUDE_CHAT_PREFIX).
const IMPORTED_CHAT = 'claude-c1a00000-0000-4000-8000-000000000001';
const FIRST_QUESTION = 'Which vegetables grow in partial shade?';

async function signedIn(context: BrowserContext, baseURL: string): Promise<Page> {
	await setFlagOverrides(context, baseURL, FLAGS);
	const page = await context.newPage();
	await signInAsFreshUser(page, freshTestEmail());
	return page;
}

test(
	"an old chat address opens its owner's imported conversation, and is not found for anyone else",
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ browser, baseURL }) => {
		test.setTimeout(120_000);
		const owner = await browser.newContext({ baseURL });
		const other = await browser.newContext({ baseURL });
		const signedOut = await browser.newContext({ baseURL });
		try {
			const a = await signedIn(owner, baseURL!);
			const imported = await a.request.post('/chat/api/v2/import/claude', {
				data: claudeFixture()
			});
			expect(imported.status(), `the Claude import answered ${imported.status()}`).toBe(200);
			expect(await imported.json()).toMatchObject({ imported: 2, refused: null });

			// The owner's bookmark lands on the conversation the chat became.
			await a.goto(chatPath(`/c/${IMPORTED_CHAT}`), { waitUntil: 'domcontentloaded' });
			await a.waitForURL(CONVERSATION_URL, { timeout: 30_000 });
			await expect(
				a.locator('[data-message-type="user"]').filter({ hasText: FIRST_QUESTION })
			).toBeVisible({ timeout: 30_000 });

			// An id nobody imported is not found, for the owner too.
			const unknown = await a.goto(chatPath('/c/no-such-chat-0000'), {
				waitUntil: 'domcontentloaded'
			});
			expect(unknown?.status(), 'an unknown chat id').toBe(404);

			// Another signed-in account gets the same not-found, not the owner's chat.
			const b = await signedIn(other, baseURL!);
			const theirs = await b.goto(chatPath(`/c/${IMPORTED_CHAT}`), {
				waitUntil: 'domcontentloaded'
			});
			expect(theirs?.status(), "another account asking for the owner's chat id").toBe(404);
			expect(b.url()).not.toMatch(CONVERSATION_URL);

			// Signed out, the same.
			await setFlagOverrides(signedOut, baseURL!, FLAGS);
			const guest = await signedOut.newPage();
			const anon = await guest.goto(chatPath(`/c/${IMPORTED_CHAT}`), {
				waitUntil: 'domcontentloaded'
			});
			expect(anon?.status(), 'a signed-out visitor asking for the chat id').toBe(404);
			expect(guest.url()).not.toMatch(CONVERSATION_URL);
		} finally {
			await owner.close();
			await other.close();
			await signedOut.close();
		}
	}
);

test(
	'an old share address the import did not write is a plain not-found page, never a redirect',
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ browser, baseURL }) => {
		const context = await browser.newContext({ baseURL });
		try {
			await setFlagOverrides(context, baseURL!, FLAGS);
			const page = await context.newPage();
			for (const id of ['5b0c7f1e-0000-4000-8000-00000000dead', 'not-a-share']) {
				const res = await page.goto(chatPath(`/s/${id}`), { waitUntil: 'domcontentloaded' });
				expect(res?.status(), `/s/${id}`).toBe(404);
				expect(new URL(page.url()).pathname, 'the page stayed where it was asked for').toBe(
					chatPath(`/s/${id}`)
				);
			}
		} finally {
			await context.close();
		}
	}
);
