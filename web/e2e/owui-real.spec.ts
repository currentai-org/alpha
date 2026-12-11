// A person moves from a real Open WebUI 0.12.5 to Alpha and finds what they made there. The source is the
// install selfhost/open-webui-usage/owui-real.sh starts and seeds through Open WebUI's own API (seed.py --rich),
// not a fixture: the importer reads the rows that Open WebUI itself wrote.
//
//   1. The first import reports parity and stores every folder, memory, note and share link the source holds.
//   2. The seeded person signs in by email code and finds their folder in the sidebar, their memory as a
//      memory note, their note as a Markdown file in My files, and their shared chat at /r/<the same token>.
//      Open WebUI's own addresses keep working: /c/<chat id> opens the conversation for its owner (and is
//      not found signed out), and /s/<share id> opens the shared chat.
//   3. A turn added to one of their chats through Open WebUI's API is the only change a rerun writes: the
//      chat shows the new turn, and no folder, memory note, share link or conversation is lost.
//
// Run by .github/workflows/open-webui-import-scale.yml through owui-real.sh, which sets:
// OWUI_BASE_URL (Alpha), OPEN_WEBUI_URL, OWUI_DATABASE_URL (Open WebUI's Postgres), OWUI_DATA_DIR,
// DATABASE_URL (Alpha's) and OWUI_MARKER (the seed's marker; every seeded text and email carries it).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dismissWelcome, signInByEmailCode } from './selfhost-stack';

const need = (name: string) => {
	const v = process.env[name];
	if (!v) throw new Error(`${name} must be set; owui-real.sh sets it`);
	return v;
};
const base = (process.env.OWUI_BASE_URL ?? 'http://localhost:4173').replace(/\/$/, '');
const openWebUi = need('OPEN_WEBUI_URL').replace(/\/$/, '');
const owuiDb = need('OWUI_DATABASE_URL');
const alphaDb = need('DATABASE_URL');
const dataDir = need('OWUI_DATA_DIR');
const marker = need('OWUI_MARKER');
const person = `${marker}-a@example.test`;
// owui-real.sh runs Playwright from web/, where `pnpm import:open-webui` is defined.
const webDir = process.cwd();

const sql = (url: string, query: string) =>
	execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', query], {
		encoding: 'utf8'
	}).trim();
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const alpha = (query: string) => sql(alphaDb, query);
const owui = (query: string) => sql(owuiDb, query);

/** The importer as an operator runs it from a checkout; prints its report so a failed count says why. */
function importOnce(): string {
	const report = execFileSync(
		'pnpm',
		['import:open-webui', owuiDb, '--data-dir', dataDir, '--model', 'seed-model'],
		{ cwd: webDir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
	);
	console.log(report);
	return report;
}

/** Field `field` of every "<label>:" line of the report, summed over people. */
function sum(report: string, label: string, field: string): number {
	let n = 0;
	for (const line of report.split('\n')) {
		const m = line.match(new RegExp(`^\\s*${label}:\\s+(.*)$`));
		const hit = m?.[1].match(new RegExp(`(\\d+) ${field}\\b`));
		if (hit) n += Number(hit[1]);
	}
	return n;
}

const KINDS = [
	['folders', 'folder'],
	['memories', 'memory'],
	['notes', 'note'],
	['shares', 'shared_chat']
] as const;

/** What a person's Alpha account holds, by kind; a rerun may add to it and never take from it. */
function holdings(owner: string) {
	const count = (table: string) =>
		Number(alpha(`select count(*) from ${table} where user_id = ${lit(owner)}`));
	return {
		conversations: count('conversations'),
		folders: count('conversation_folders'),
		memoryNotes: count('memory_notes'),
		shares: count('shared_conversations')
	};
}

const run: {
	owner: string;
	chatId: string;
	conversationId: string;
	before?: ReturnType<typeof holdings>;
} = {
	owner: '',
	chatId: '',
	conversationId: ''
};

test.describe.serial('A real Open WebUI 0.12.5 install moves to Alpha', () => {
	test('the first import stores every folder, memory, note and share link, and reports parity', () => {
		const report = importOnce();
		expect(report, 'first run: parity: OK').toMatch(/^parity: OK$/m);
		for (const [label, table] of KINDS) {
			const held = Number(owui(`select count(*) from ${table}`));
			expect(held, `the seeded install holds ${label}`).toBeGreaterThan(0);
			expect(sum(report, label, 'in'), `the report counts every ${table} row`).toBe(held);
			expect(sum(report, label, 'stored'), `every ${table} row is stored`).toBe(held);
		}
	});

	test('the person signs in and finds their folder, memory, note and shared chat', async ({
		browser
	}) => {
		const context = await browser.newContext({
			baseURL: base,
			viewport: { width: 1280, height: 900 }
		});
		try {
			await signInByEmailCode(context.request, base, person, alpha);
			run.owner = alpha(`select id from users where doc->>'email' = ${lit(person)}`);
			expect(run.owner, 'the import made the account the code signed in to').not.toBe('');

			const page = await context.newPage();
			await dismissWelcome(page);
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			await expect(
				page.locator('[data-folder]:visible').filter({ hasText: `${marker} folder` }),
				'the folder made in Open WebUI is in the sidebar'
			).toBeVisible({ timeout: 60_000 });
			const owuiChat1 = owui(
				`select c.id from chat c join "user" u on u.id = c.user_id where u.email = ${lit(person)} and c.title = ${lit(`${marker} chat 1`)}`
			);
			const folderId = owui(`select folder_id from chat where id = ${lit(owuiChat1)}`);
			run.chatId = owuiChat1;
			run.conversationId = alpha(
				`select id from conversations where user_id = ${lit(run.owner)} and doc->>'syncClientId' = ${lit(owuiChat1)}`
			);
			expect(
				alpha(`select folder_id from conversations where id = ${lit(run.conversationId)}`),
				'the chat Open WebUI filed in the folder is filed in the same folder'
			).toBe(folderId);
			await page.screenshot({ path: test.info().outputPath('sidebar.png'), fullPage: true });

			// The chat's old Open WebUI address opens the conversation it became.
			await page.goto(`/c/${owuiChat1}`, { waitUntil: 'domcontentloaded' });
			await page.waitForURL(new RegExp(`/conversation/${run.conversationId}$`), {
				timeout: 30_000
			});

			await page.goto('/settings/memory', { waitUntil: 'domcontentloaded' });
			await expect(
				page.getByTestId('memory-note-title').filter({ hasText: `${marker} a remembered fact` }),
				'the memory is a memory note'
			).toBeVisible({ timeout: 30_000 });
			await page.screenshot({ path: test.info().outputPath('memory.png'), fullPage: true });

			await page.goto('/storage', { waitUntil: 'domcontentloaded' });
			await page
				.getByRole('button', { name: new RegExp(`^Open owui-[A-Za-z0-9]+-${marker} note\\.md$`) })
				.click({ timeout: 30_000 });
			await expect(
				page.getByTestId('file-preview'),
				'the note opens from My files with the Markdown Open WebUI held'
			).toContainText(`${marker} note body`, { timeout: 30_000 });
			await page.screenshot({ path: test.info().outputPath('note.png'), fullPage: true });
		} finally {
			await context.close();
		}

		// A share link keeps working for whoever had it: a signed-out reader opens it on the same token.
		const token = owui(
			`select s.id from shared_chat s join "user" u on u.id = s.user_id where u.email = ${lit(person)}`
		);
		const reader = await browser.newContext({ baseURL: base });
		try {
			const page = await reader.newPage();
			const res = await page.goto(`/r/${token}`, { waitUntil: 'domcontentloaded' });
			expect(res?.status(), `/r/<the Open WebUI share token> answered ${res?.status()}`).toBe(200);
			await expect(page.getByTestId('shared-chat')).toContainText(`${marker} user text 0`, {
				timeout: 30_000
			});
			await page.screenshot({ path: test.info().outputPath('share.png'), fullPage: true });

			// Its old Open WebUI address goes to the same viewer; the chat's own old address does not open
			// for a signed-out reader.
			await page.goto(`/s/${token}`, { waitUntil: 'domcontentloaded' });
			await page.waitForURL(new RegExp(`/r/${token}$`), { timeout: 30_000 });
			await expect(page.getByTestId('shared-chat')).toContainText(`${marker} user text 0`, {
				timeout: 30_000
			});
			const chat = await page.goto(`/c/${run.chatId}`, { waitUntil: 'domcontentloaded' });
			expect(chat?.status(), "a signed-out reader asking for the chat's old address").toBe(404);
		} finally {
			await reader.close();
		}
	});

	test('a turn added in Open WebUI is the only change a rerun writes, and nothing is lost', async ({
		browser,
		request
	}) => {
		expect(run.conversationId, 'the sign-in test found the conversation').not.toBe('');
		run.before = holdings(run.owner);

		// The person goes back to Open WebUI and continues the chat, through its own API as its web app does.
		const signedIn = await request.post(`${openWebUi}/api/v1/auths/signin`, {
			data: { email: person, password: `${marker}-pw1!` }
		});
		expect(signedIn.ok(), `Open WebUI sign-in answered ${signedIn.status()}`).toBe(true);
		const auth = { Authorization: `Bearer ${(await signedIn.json()).token}` };
		const got = await request.get(`${openWebUi}/api/v1/chats/${run.chatId}`, { headers: auth });
		expect(got.ok(), `reading the chat from Open WebUI answered ${got.status()}`).toBe(true);
		const chat = (await got.json()).chat;
		const now = Math.floor(Date.now() / 1000);
		let parent: string = chat.history.currentId;
		for (const [role, content] of [
			['user', `${marker} asked again after the move`],
			['assistant', `${marker} answered again after the move`]
		]) {
			const id = randomUUID();
			chat.history.messages[id] = {
				id,
				parentId: parent,
				childrenIds: [],
				role,
				content,
				timestamp: now
			};
			if (role === 'assistant') chat.history.messages[id].model = 'seed-model';
			chat.history.messages[parent].childrenIds.push(id);
			parent = id;
		}
		chat.history.currentId = parent;
		chat.messages = Object.values(chat.history.messages);
		const saved = await request.post(`${openWebUi}/api/v1/chats/${run.chatId}`, {
			headers: auth,
			data: { chat }
		});
		expect(saved.ok(), `saving the turn in Open WebUI answered ${saved.status()}`).toBe(true);

		const report = importOnce();
		expect(report, 'rerun: parity: OK').toMatch(/^parity: OK$/m);
		expect(
			sum(report, 'conversations', 'updated'),
			'the rerun updates the one continued chat'
		).toBe(1);
		expect(sum(report, 'conversations', 'imported'), 'the rerun imports no other chat').toBe(0);
		for (const [label] of KINDS) {
			expect(sum(report, label, 'updated'), `the rerun updates no ${label}`).toBe(0);
		}
		expect(holdings(run.owner), 'the rerun takes nothing from the account').toEqual(run.before);

		const context = await browser.newContext({
			baseURL: base,
			viewport: { width: 1280, height: 900 }
		});
		try {
			await signInByEmailCode(context.request, base, person, alpha);
			const page = await context.newPage();
			await dismissWelcome(page);
			await page.goto(`/conversation/${run.conversationId}`, { waitUntil: 'domcontentloaded' });
			await expect(
				page
					.locator('[data-message-type="user"]')
					.filter({ hasText: `${marker} asked again after the move` }),
				'the turn added in Open WebUI is in the conversation'
			).toBeVisible({ timeout: 30_000 });
			await expect(
				page.locator('[data-message-type="user"]').filter({ hasText: `${marker} user text 0` }),
				'the turns imported the first time are still there'
			).toBeVisible();
			await page.screenshot({ path: test.info().outputPath('rerun.png'), fullPage: true });
		} finally {
			await context.close();
		}
	});
});
