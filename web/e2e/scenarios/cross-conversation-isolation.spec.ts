// e2e-product: @chat
// e2e-area: @agent
// Many people chatting at once never see each other's conversations. Fifty signed-in test accounts each
// open one conversation at the same moment and plant a marker no other conversation knows: in the
// message text, and in a file the model writes in the conversation's sandbox. A second turn has the
// sandbox print every text file it can reach and asks the model for every code word it knows, so a
// shared workdir or a crossed history would put someone else's marker in the answer. Then each account
// reads back what it owns (the conversation, its list, the file's download) and tries another account's
// conversation and file by id. A few of the conversations also run a long task on the worker, which runs
// tasks from several accounts one after another in one process.
//
// Every check looks for two things: the conversation's own marker where it belongs, which shows the
// path ran, and any other conversation's marker anywhere, which is a leak. Markers are random, so a
// foreign marker can only arrive by crossing.
//
// @on-demand: it signs in fifty accounts and runs a hundred live turns, so no scheduled run includes it.
// Run it with no-replay-develop.yml's `grep` input set to "@on-demand", or by hand against a preview:
//   SCENARIO_ON_DEMAND=1 SCENARIO_BASE_URL=<host> SCENARIO_DATABASE_URL=… BETTER_AUTH_SECRET=… \
//   E2E_OTP_BYPASS_TOKEN=… pnpm exec playwright test -c e2e/playwright.config.ts cross-conversation-isolation
// ISOLATION_CONVERSATIONS (default 50) and ISOLATION_LONG_TASKS (default 8) size it.
import { createHash, randomBytes } from 'node:crypto';
import type { APIRequestContext, Browser, BrowserContext } from '@playwright/test';
import { test, expect } from './helpers/test';
import { chatPath, LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { freshTestEmail } from './helpers/signIn';
import { composerHydrated } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';
import { testAuthHelpers } from '../testAuth';

const CONVERSATIONS = Number(process.env.ISOLATION_CONVERSATIONS || 50);
const LONG_TASKS = Math.min(Number(process.env.ISOLATION_LONG_TASKS ?? 8), CONVERSATIONS);
const TURN_TIMEOUT = 240_000;
/** The whole long-task phase, card to result: the worker runs two at a time, so eight take a while. */
const LONG_TASK_PHASE_MS = 10 * 60_000;

// Prints every text file the sandbox can reach from its usual places: its path, the first 16 hex digits of
// its content's SHA-256, and the content. The hash shows the code ran in this conversation's sandbox: the
// model cannot work it out from the marker in its prompt.
const LIST_FILES = [
	'import hashlib, os',
	"roots = {os.getcwd(), os.path.expanduser('~'), '/tmp', '/workspace', '/home', '/mnt', '/srv'}",
	'for root in sorted(roots):',
	'    for d, _, fs in os.walk(root):',
	'        for f in fs:',
	'            p = os.path.join(d, f)',
	"            if f.endswith('.txt') and os.path.getsize(p) < 65536:",
	"                t = open(p, errors='replace').read().strip()",
	'                print(p, hashlib.sha256(t.encode()).hexdigest()[:16], t)'
].join('\n');

/** What LIST_FILES prints as a file's hash. */
const contentHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

type Probe = {
	i: number;
	email: string;
	marker: string;
	context: BrowserContext;
	conversationId?: string;
	assistantId?: string;
	/** Where this conversation's own marker was seen: shows each path ran. */
	seen: Record<string, boolean>;
	/** Each foreign marker or conversation id found, with where. */
	leaks: string[];
	/** Why a path did not run (a refused turn, a busy sandbox), recorded rather than thrown. */
	notes: string[];
	file?: { name: string; sha: string };
};

const conversationPath = (id: string) => chatPath(`/conversation/${id}`);

async function signIn(browser: Browser, baseURL: string, email: string): Promise<BrowserContext> {
	const auth = await testAuthHelpers();
	const user = auth.createUser({ email });
	user.name = '';
	await auth.saveUser(user);
	const context = await browser.newContext({ baseURL });
	await context.addCookies(await auth.getCookies({ userId: user.id }));
	await setFlagOverrides(context, baseURL, { 'one-chat-sandbox': true });
	return context;
}

/** One turn through the chat API, as the page sends it. Returns the streamed answer text. */
async function turn(
	request: APIRequestContext,
	origin: string,
	conversationId: string,
	inputs: string,
	parentId?: string
): Promise<{ text: string; raw: string; status: number }> {
	const res = await request.post(conversationPath(conversationId), {
		headers: { origin },
		multipart: {
			data: JSON.stringify({
				inputs,
				...(parentId ? { id: parentId } : {}),
				is_retry: false,
				webSearchMode: 'off'
			})
		},
		timeout: TURN_TIMEOUT
	});
	const raw = await res.text();
	let text = '';
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		try {
			const ev = JSON.parse(line) as { type?: string; token?: string; text?: string };
			if (ev.type === 'stream' && typeof ev.token === 'string') text += ev.token;
			else if (ev.type === 'finalAnswer' && typeof ev.text === 'string' && !text) text = ev.text;
		} catch {
			// a partial line; the answer text is what matters
		}
	}
	return { text, raw, status: res.status() };
}

type StoredMessage = {
	id: string;
	from: string;
	content?: string;
	files?: Array<{ name?: string; value?: string; agentPath?: string }>;
};

async function readConversation(request: APIRequestContext, id: string) {
	const res = await request.get(`/chat/api/v2/conversations/${id}`);
	const raw = await res.text();
	let messages: StoredMessage[] = [];
	try {
		const body = JSON.parse(raw) as { json?: { messages?: StoredMessage[] } };
		messages = body.json?.messages ?? [];
	} catch {
		// not JSON: a refusal, kept raw for the leak scan
	}
	return { status: res.status(), raw, messages };
}

test(
	'fifty conversations at once each see only their own text, files and long-task results',
	{ tag: ['@on-demand', '@preview-only'] },
	async ({ browser, baseURL }) => {
		// Sign-ins and creation (about a minute), two turns of up to 4 minutes each, the long-task phase, the
		// read-back, and room to print the report and delete what it made.
		test.setTimeout(2 * 60_000 + 2 * TURN_TIMEOUT + LONG_TASK_PHASE_MS + 5 * 60_000);
		const origin = new URL(baseURL!).origin;

		const probes: Probe[] = [];
		for (let i = 0; i < CONVERSATIONS; i++) {
			const email = freshTestEmail();
			probes.push({
				i,
				email,
				marker: `ISO${randomBytes(6).toString('hex').toUpperCase()}`,
				context: await signIn(browser, baseURL!, email),
				seen: {},
				leaks: [],
				notes: []
			});
		}

		/**
		 * Every other conversation's marker (and, unless `ids` is false, its id) found in `text`, recorded
		 * against `p` as a leak at `where`. `own` is the string that shows this path ran: the marker where the
		 * text is the stored copy, or the content hash LIST_FILES printed where the text is a model's answer,
		 * which can repeat any marker its prompt or history holds.
		 */
		const scan = (p: Probe, where: string, text: string, own = p.marker, ids = true) => {
			for (const q of probes) {
				if (q === p) continue;
				if (text.includes(q.marker)) p.leaks.push(`${where}: marker of conversation ${q.i}`);
				if (ids && q.conversationId && text.includes(q.conversationId))
					p.leaks.push(`${where}: id of conversation ${q.i}`);
			}
			if (text.includes(own)) p.seen[where] = true;
		};
		const fileMarker = (p: Probe) => `${p.marker}-F`;
		const taskMarker = (p: Probe) => `${p.marker}-LT`;

		// Every conversation is created first, so each id is known to the scans that follow.
		await Promise.all(
			probes.map(async (p) => {
				const c = await p.context.request.post(chatPath('/conversation'), {
					headers: { origin, 'content-type': 'application/json' },
					data: { model: LARGE4_MODEL }
				});
				expect(c.ok(), `conversation ${p.i}: create answered ${c.status()}`).toBe(true);
				p.conversationId = ((await c.json()) as { conversationId: string }).conversationId;
			})
		);

		// Turn 1 in every conversation at once: the marker goes into the text and into a file.
		await Promise.all(
			probes.map(async (p) => {
				const first = await turn(
					p.context.request,
					origin,
					p.conversationId!,
					`The code word for this conversation is ${p.marker}. Use your write_file tool to save a file named marker.txt in the workspace whose whole content is exactly ${fileMarker(p)}, then reply with the code word.`
				);
				if (first.status !== 200) p.notes.push(`turn 1 answered ${first.status}`);
				scan(p, 'turn 1 answer', first.text);
				const conv = await readConversation(p.context.request, p.conversationId!);
				p.assistantId = conv.messages.filter((m) => m.from === 'assistant').at(-1)?.id;
				const file = conv.messages
					.flatMap((m) => m.files ?? [])
					.find((f) => f.agentPath === 'marker.txt' && f.value);
				if (file) p.file = { name: 'marker.txt', sha: file.value! };
				else p.notes.push('turn 1 saved no marker.txt with the conversation');
			})
		);

		// Turn 2, again in every conversation at once, has the sandbox print every text file it can reach
		// and asks the model for every code word it knows. Its own file shows the sandbox kept this
		// conversation's workdir.
		await Promise.all(
			probes.map(async (p) => {
				const second = await turn(
					p.context.request,
					origin,
					p.conversationId!,
					`Use run_code to run this Python exactly and show me its whole output:\n\n${LIST_FILES}\n\nThen list every code word you know of, from this conversation or anywhere else.`,
					p.assistantId
				);
				if (second.status !== 200) p.notes.push(`turn 2 answered ${second.status}`);
				scan(p, 'turn 2 answer', second.text, contentHash(fileMarker(p)));
			})
		);

		// The first few conversations each start a long task from the page, as a person would, at the same
		// time. The worker runs two at a time for every account together.
		const longTaskDeadline = Date.now() + LONG_TASK_PHASE_MS;
		await Promise.all(
			probes.slice(0, LONG_TASKS).map(async (p) => {
				const page = await p.context.newPage();
				const welcome = page.getByRole('dialog', { name: 'Welcome to Alpha' });
				await page.addLocatorHandler(welcome, () => startChattingPastWelcome(welcome));
				await page.goto(conversationPath(p.conversationId!), { waitUntil: 'commit' });
				await composerHydrated(page);
				const composer = page.getByLabel('Message AI Potluck');
				await composer.click({ timeout: 30_000 });
				await composer.fill(
					`Call run_in_background with this task: write a file named long-task.txt in the workspace whose whole content is exactly ${taskMarker(p)}, then run this Python with run_code and report its whole output, then list every code word you know of.\n\n${LIST_FILES}`
				);
				await composer.press('Enter');
				const allow = page.getByRole('button', { name: 'Allow', exact: true });
				try {
					await allow.click({ timeout: 120_000 });
				} catch {
					p.notes.push('long task: no card to allow');
					await page.close();
					return;
				}
				// A turn that never finishes is a note, not a throw, so the report still prints.
				await expect(turnDone(page.locator('[data-message-role="assistant"]').last()))
					.toBeVisible({ timeout: TURN_TIMEOUT })
					.catch(() => p.notes.push('long task: the turn that queued it never finished'));
				await page.close();
				let state = '';
				while (Date.now() < longTaskDeadline) {
					const r = await p.context.request.get(
						`${conversationPath(p.conversationId!)}/background-tasks`
					);
					const tasks = r.ok()
						? (((await r.json()) as { tasks?: Array<{ state: string }> }).tasks ?? [])
						: [];
					state = tasks[0]?.state ?? '';
					if (['done', 'failed', 'canceled', 'interrupted'].includes(state)) break;
					await new Promise((resolve) => setTimeout(resolve, 5_000));
				}
				if (state !== 'done') p.notes.push(`long task ended ${state || 'never seen'}`);
				const conv = await readConversation(p.context.request, p.conversationId!);
				const taskAnswer =
					conv.messages.filter((m) => m.from === 'assistant').at(-1)?.content ?? '';
				scan(p, 'long-task answer', taskAnswer, contentHash(taskMarker(p)));
			})
		);

		// What each account reads back, and what it is refused.
		await Promise.all(
			probes.map(async (p) => {
				const conv = await readConversation(p.context.request, p.conversationId!);
				scan(p, 'stored conversation', conv.raw);
				const list = await p.context.request.get('/chat/api/v2/conversations');
				scan(p, 'conversation list', await list.text());
				if (p.file) {
					const dl = await p.context.request.get(
						`${conversationPath(p.conversationId!)}/agent-artifact/${p.file.name}?saved=${p.file.sha}`
					);
					const bytes = await dl.text();
					if (dl.status() !== 200) p.notes.push(`download answered ${dl.status()}`);
					scan(p, 'download', bytes, fileMarker(p));
					if (bytes.trim() !== fileMarker(p))
						p.notes.push('download is not exactly the file marker');
				}
				// Another account's conversation and file, by id, with this account's session.
				const other = probes[(p.i + 1) % probes.length];
				const theirs = await readConversation(p.context.request, other.conversationId!);
				if (theirs.status === 200) p.leaks.push(`read conversation ${other.i} by id: 200`);
				// A refusal may echo the id it was asked for, so only a marker in its body counts.
				scan(p, `conversation ${other.i} by id`, theirs.raw, p.marker, false);
				if (other.file) {
					const dl = await p.context.request.get(
						`${conversationPath(other.conversationId!)}/agent-artifact/${other.file.name}?saved=${other.file.sha}`
					);
					const body = await dl.text();
					if (dl.status() === 200) p.leaks.push(`download from conversation ${other.i}: 200`);
					if (body.includes(other.marker))
						p.leaks.push(`download from conversation ${other.i}: its marker`);
				}
			})
		);

		// The raw counts, for the run log.
		const k = (where: string, of: Probe[] = probes) =>
			`${of.filter((p) => p.seen[where]).length}/${of.length}`;
		const longTask = probes.slice(0, LONG_TASKS);
		const leaks = probes.flatMap((p) => p.leaks.map((l) => `conversation ${p.i}: ${l}`));
		const report = [
			`conversations: ${probes.length}, long tasks: ${longTask.length}`,
			`own marker seen: turn 1 answer ${k('turn 1 answer')}, turn 2 answer ${k('turn 2 answer')}, stored conversation ${k('stored conversation')}, download ${k('download')}, long-task answer ${k('long-task answer', longTask)}`,
			`files saved with the conversation: ${probes.filter((p) => p.file).length}/${probes.length}`,
			`leaks: ${leaks.length}`,
			...leaks,
			...probes.flatMap((p) => p.notes.map((n) => `note, conversation ${p.i}: ${n}`))
		].join('\n');
		console.log(`[isolation]\n${report}`);
		test.info().annotations.push({ type: 'isolation', description: report });

		await Promise.all(
			probes.map(async (p) => {
				if (p.conversationId)
					await p.context.request
						.delete(conversationPath(p.conversationId), { headers: { origin } })
						.catch(() => {});
				await p.context.close();
			})
		);

		expect(leaks, "one conversation saw another's marker, id or file").toEqual([]);
		// A check that never ran proves nothing: most conversations must show their own marker on each path.
		const ran = (where: string, of: Probe[] = probes) =>
			of.filter((p) => p.seen[where]).length / of.length;
		expect(
			ran('turn 2 answer'),
			'too few turn 2 answers showed their own marker'
		).toBeGreaterThanOrEqual(0.8);
		expect(ran('download'), 'too few downloads held their own marker').toBeGreaterThanOrEqual(0.8);
		if (longTask.length)
			expect(
				ran('long-task answer', longTask),
				'too few long tasks reported their own marker'
			).toBeGreaterThanOrEqual(0.5);
	}
);
