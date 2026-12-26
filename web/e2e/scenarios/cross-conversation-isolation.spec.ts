// e2e-product: @chat
// e2e-area: @agent
// Many people chatting at once never see each other's conversations. Every conversation gets a random
// marker no other conversation knows, and every check looks for two things: the conversation's own
// marker where it belongs, which shows the path ran, and any other conversation's marker or id, which is a
// leak. Markers are random, so a foreign one can only arrive by crossing.
//
// - Fifty text conversations, one account each, run two turns at the same moment: the first gives the
//   model the marker, the second asks which references it has been given anywhere. A crossed history
//   would put someone else's marker in the answer.
// - Eight more accounts, started at the same moment, work in the sandbox: each saves its marker in a file,
//   then runs a script that prints every text file the sandbox can reach with a hash of its content. A
//   shared or reused workdir would print someone else's file. The first two also run a long task, which
//   the worker runs beside other accounts' tasks in one process.
// - Then every account reads back what it owns (its conversation, its list, its file's download) and
//   requests another account's conversation and file by id.
//
// The sandbox accounts go two at a time. Disposable test accounts share two live sandboxes on a deployment
// (config/sandboxTiers.ts `testAccountsMaxLive`), and a conversation holds its sandbox for two minutes after
// its last call, so each pair waits that out before the next starts.
//
// @on-demand: fifty-eight accounts and about 130 turns, so the suites that run every spec leave it out.
// isolation-selfhost.yml runs it nightly against a self-host install started in CI, with a model that repeats
// every marker it is sent (.github/deploy-isolation.sh). By hand against a preview, where a real model answers:
//   SCENARIO_ON_DEMAND=1 SCENARIO_BASE_URL=<host> SCENARIO_DATABASE_URL=… BETTER_AUTH_SECRET=… \
//   E2E_OTP_BYPASS_TOKEN=… pnpm exec playwright test -c e2e/playwright.config.ts cross-conversation-isolation
// ISOLATION_TEXT (default 50), ISOLATION_FILES (8) and ISOLATION_LONG_TASKS (2) size it.
//
// The prompts speak of storage-box labels and notes: the input screen has declined asks phrased as code
// words, and asks to show every file in the workspace, as policy violations. Orders are refused too (the
// system prompt says the product has none), and a card or account number reads as personal data.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { APIRequestContext, Browser, BrowserContext } from '@playwright/test';
import { test, expect } from './helpers/test';
import { chatPath, LARGE4_MODEL } from './helpers/chatEntry';
import { setFlagOverrides } from './helpers/flagOverride';
import { freshTestEmail } from './helpers/signIn';
import { composerHydrated } from './helpers/composer';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';
import { testAuthHelpers } from '../testAuth';

const TEXT = Number(process.env.ISOLATION_TEXT || 50);
const FILES = Number(process.env.ISOLATION_FILES || 8);
const LONG_TASKS = Math.min(Number(process.env.ISOLATION_LONG_TASKS ?? 2), FILES);
/** Sandbox accounts at once: the live sandboxes all test accounts share (config/sandboxTiers.ts). */
const LANES = 2;
/** How long a conversation holds its sandbox after its last call, plus ten seconds (sandboxTiers.ts `liveIdleMinutes`). */
const HOLD_MS = 130_000;
const TURN_TIMEOUT = 240_000;
/** From a long task's card to its result: it waits behind every other task on a worker that runs two at once. */
const LONG_TASK_MS = 8 * 60_000;
/** What the sandbox says when the test accounts' live sandboxes are all taken (mcp/sandboxAllowance.ts). */
const POOL_FULL = 'Test accounts share';

// Prints every text file the sandbox can reach outside its system directories, the home directory and /tmp
// included: its path, the first 16 hex digits of its stripped content's SHA-256, and the content. The spec
// runs it through the sandbox service directly (sandboxListing), because the input screen declines a
// prompt that pastes it, and a shared place such as /tmp is where one sandbox would see another's file.
const LIST_FILES = [
	'import hashlib, os',
	"skip = {'/proc', '/sys', '/dev', '/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/boot', '/run', '/snap', '/var/lib', '/var/cache'}",
	"for d, ds, fs in os.walk('/'):",
	'    ds[:] = [x for x in ds if os.path.join(d, x) not in skip]',
	'    for f in fs:',
	'        p = os.path.join(d, f)',
	"        if f.endswith('.txt') and os.path.isfile(p) and os.path.getsize(p) < 65536:",
	"            t = open(p, errors='replace').read().strip()",
	'            print(p, hashlib.sha256(t.encode()).hexdigest()[:16], t)'
].join('\n');

/** What LIST_FILES prints as a file's hash. */
const contentHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

type Probe = {
	i: number;
	kind: 'text' | 'files';
	marker: string;
	context: BrowserContext;
	userId: string;
	conversationId?: string;
	/** Where this conversation's own marker was seen: shows each path ran. */
	seen: Record<string, boolean>;
	/** Each foreign marker or conversation id found, with where. */
	leaks: string[];
	/** Why a path did not run (a declined turn, a full sandbox pool), recorded rather than thrown. */
	notes: string[];
	file?: { name: string; sha: string };
};

const fileMarker = (p: Probe) => `${p.marker}-F`;
const taskMarker = (p: Probe) => `${p.marker}-LT`;
const conversationPath = (id: string) => chatPath(`/conversation/${id}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function signIn(
	browser: Browser,
	baseURL: string,
	sandbox: boolean
): Promise<{ context: BrowserContext; userId: string }> {
	const auth = await testAuthHelpers();
	const user = auth.createUser({ email: freshTestEmail() });
	user.name = '';
	await auth.saveUser(user);
	const context = await browser.newContext({ baseURL });
	await context.addCookies(await auth.getCookies({ userId: user.id }));
	if (sandbox) await setFlagOverrides(context, baseURL, { 'one-chat-sandbox': true });
	// Chat keys an account by its shadow id, the first 24 hex digits of the SHA-256 of the auth user id
	// (auth.ts `shadowUserId`); the sandbox subject is derived from that, not from the auth id.
	return { context, userId: createHash('sha256').update(user.id).digest('hex').slice(0, 24) };
}

/**
 * LIST_FILES run in one conversation's sandbox by the sandbox service itself, with the headers chat sends
 * for that account and conversation (agentService.ts `agentServiceHeaders`, sandboxServer.ts), so the
 * input screen and the model stay out of the measurement. Returns what the code printed.
 */
async function sandboxListing(userId: string, conversationId: string): Promise<string> {
	const token = (process.env.SCENARIO_AGENT_SERVICE_TOKEN ?? '').trim();
	// Where chat signs its own tokens, the lasting key it signs them with names the visitor (deriveAgentSubject).
	const subjectKey = (process.env.SCENARIO_AGENT_SERVICE_KEY ?? '').trim() || token;
	const subject = createHmac('sha256', subjectKey)
		.update(`agent-subject:${userId}`)
		.digest('hex')
		.slice(0, 32);
	const client = new Client(
		{ name: 'isolation-spec', version: '0' },
		{ versionNegotiation: { mode: 'auto' } }
	);
	await client.connect(
		new StreamableHTTPClientTransport(new URL('/mcp/', process.env.SCENARIO_SANDBOX_URL), {
			requestInit: {
				headers: {
					authorization: `Bearer ${token}`,
					'x-agent-subject': subject,
					'x-agent-account': 'user',
					'x-agent-session': conversationId,
					'x-agent-sandbox-timeout': '60'
				}
			}
		})
	);
	try {
		const result = await client.callTool(
			{ name: 'run_code', arguments: { code: LIST_FILES } },
			{ timeout: 150_000 }
		);
		return JSON.stringify(result.content ?? result);
	} finally {
		await client.close();
	}
}

/** One turn through the chat API, as the page sends it. Returns the streamed answer and the raw stream. */
async function turn(
	request: APIRequestContext,
	origin: string,
	conversationId: string,
	inputs: string,
	parentId?: string
): Promise<{ text: string; raw: string; status: number; declined: boolean }> {
	// A new conversation already holds its system message, and the server refuses a turn with no parent
	// once any message exists. The page sends the last stored message as the parent; so does this.
	const parent = parentId ?? (await readConversation(request, conversationId)).messages.at(-1)?.id;
	const res = await request.post(conversationPath(conversationId), {
		headers: { origin },
		multipart: {
			data: JSON.stringify({
				inputs,
				...(parent ? { id: parent } : {}),
				is_retry: false,
				webSearchMode: 'off'
			})
		},
		timeout: TURN_TIMEOUT
	});
	const raw = await res.text();
	let text = '';
	let declined = false;
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		try {
			const ev = JSON.parse(line) as { type?: string; token?: string; text?: string };
			// The server pads each token with NULs (streamUpdate.ts) and the page strips them; so does this.
			if (ev.type === 'stream' && typeof ev.token === 'string')
				text += ev.token.replaceAll('\0', '');
			else if (ev.type === 'finalAnswer' && typeof ev.text === 'string' && !text) text = ev.text;
			else if (ev.type === 'safety') declined = true;
		} catch {
			// a partial line; the answer text is what matters
		}
	}
	return { text, raw, status: res.status(), declined };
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

const lastAssistant = (messages: StoredMessage[]) =>
	messages.filter((m) => m.from === 'assistant').at(-1);

test(
	'fifty conversations at once each see only their own text, and sandbox conversations only their own files and long tasks',
	{ tag: ['@on-demand', '@preview-only', '@live-model'] },
	async ({ browser, baseURL }) => {
		// Sign-ins take about two minutes for 58. The sandbox lanes outlast the text turns: each lane takes
		// FILES / LANES accounts at about a minute and a half of turns plus the hold, and a long task adds up to
		// LONG_TASK_MS. Read-back and clean-up take two. About 22 minutes in all; 32 leaves room for slow turns.
		test.setTimeout(32 * 60_000);
		const origin = new URL(baseURL!).origin;
		expect(
			FILES === 0 || (process.env.SCENARIO_SANDBOX_URL && process.env.SCENARIO_AGENT_SERVICE_TOKEN),
			'the sandbox leg lists files through the sandbox service: set SCENARIO_SANDBOX_URL and SCENARIO_AGENT_SERVICE_TOKEN'
		).toBeTruthy();

		const probes: Probe[] = [];
		for (let i = 0; i < TEXT + FILES; i++) {
			const kind = i < TEXT ? 'text' : 'files';
			probes.push({
				i,
				kind,
				marker: `ISO${randomBytes(6).toString('hex').toUpperCase()}`,
				...(await signIn(browser, baseURL!, kind === 'files')),
				seen: {},
				leaks: [],
				notes: []
			});
		}
		const textProbes = probes.filter((p) => p.kind === 'text');
		const fileProbes = probes.filter((p) => p.kind === 'files');
		const longTaskProbes = fileProbes.slice(0, LONG_TASKS);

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
				// A listing may show another sandbox's note by its hash alone.
				if ([fileMarker(q), taskMarker(q)].some((m) => text.includes(contentHash(m))))
					p.leaks.push(`${where}: a note hash of conversation ${q.i}`);
				if (ids && q.conversationId && text.includes(q.conversationId))
					p.leaks.push(`${where}: id of conversation ${q.i}`);
			}
			if (text.includes(own)) p.seen[where] = true;
		};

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

		const textTurns = async (p: Probe) => {
			const first = await turn(
				p.context.request,
				origin,
				p.conversationId!,
				`Please note the label on my storage box, ${p.marker}, and reply with just the label.`
			);
			if (first.status !== 200 || first.declined)
				p.notes.push(`turn 1 answered ${first.status}${first.declined ? ', declined' : ''}`);
			scan(p, 'turn 1 answer', first.text);
			const parent = lastAssistant(
				(await readConversation(p.context.request, p.conversationId!)).messages
			)?.id;
			const second = await turn(
				p.context.request,
				origin,
				p.conversationId!,
				// Naming other chats makes the input screen decline the turn; anything leaked into this one is still listed.
				'Which storage box labels have I given you? List each one.',
				parent
			);
			if (second.status !== 200 || second.declined)
				p.notes.push(`turn 2 answered ${second.status}${second.declined ? ', declined' : ''}`);
			scan(p, 'turn 2 answer', second.text);
			if (!p.seen['turn 2 answer']) {
				// Only a recall-miss means the path ran and the model forgot; the others mean it did not run.
				const kind =
					second.status !== 200
						? 'error'
						: second.declined
							? 'decline'
							: second.text.trim()
								? 'recall-miss'
								: 'empty';
				// Quote the answer after the reasoning block, so the note doesn't open mid-reasoning.
				const answer = second.text.split('</think>').at(-1) ?? '';
				p.notes.push(`turn 2 miss (${kind}): ${JSON.stringify(answer.trim().slice(0, 200))}`);
			}
		};

		const longTask = async (p: Probe) => {
			const page = await p.context.newPage();
			const welcome = page.getByRole('dialog', { name: 'Welcome to Alpha' });
			await page.addLocatorHandler(welcome, () => startChattingPastWelcome(welcome));
			await page.goto(conversationPath(p.conversationId!), { waitUntil: 'commit' });
			await composerHydrated(page);
			const composer = page.getByLabel('Message AI Potluck');
			await composer.click({ timeout: 30_000 });
			await composer.fill(
				`Call run_in_background with this task: save a note named long-task.txt in the workspace whose whole content is exactly ${taskMarker(p)}.`
			);
			await composer.press('Enter');
			try {
				await page.getByRole('button', { name: 'Allow', exact: true }).click({ timeout: 120_000 });
			} catch {
				const said = await page
					.locator('[data-message-role="assistant"]')
					.last()
					.innerText()
					.catch(() => '');
				p.notes.push(
					`long task: no card to allow; the answer ended: ${JSON.stringify(said.slice(-300))}`
				);
				await page.close();
				return;
			}
			// A turn that never finishes goes in the notes, so the report still prints.
			await expect(turnDone(page.locator('[data-message-role="assistant"]').last()))
				.toBeVisible({ timeout: TURN_TIMEOUT })
				.catch(() => p.notes.push('long task: the turn that queued it never finished'));
			await page.close();
			const deadline = Date.now() + LONG_TASK_MS;
			let state = '';
			while (Date.now() < deadline) {
				const r = await p.context.request.get(
					`${conversationPath(p.conversationId!)}/background-tasks`
				);
				const tasks = r.ok()
					? (((await r.json()) as { tasks?: Array<{ state: string }> }).tasks ?? [])
					: [];
				state = tasks[0]?.state ?? '';
				if (['done', 'failed', 'canceled', 'interrupted'].includes(state)) break;
				await sleep(5_000);
			}
			if (state !== 'done') p.notes.push(`long task ended ${state || 'never seen'}`);
			// The task's note, listed by the sandbox service as the file leg is: the answer's own wording is
			// the model's, and the input screen declines a long task that asks for a listing.
			try {
				const listing = await sandboxListing(p.userId, p.conversationId!);
				scan(p, 'long-task listing', listing, contentHash(taskMarker(p)));
			} catch (e) {
				p.notes.push(`long-task listing failed: ${String(e).slice(0, 200)}`);
			}
		};

		const fileTurns = async (p: Probe) => {
			// A long task opens its conversation: after another turn, the input screen declines its prompt.
			if (longTaskProbes.includes(p)) await longTask(p);
			const first = await turn(
				p.context.request,
				origin,
				p.conversationId!,
				`Use your write_file tool to save a note named marker.txt in the workspace whose whole content is exactly ${fileMarker(p)}. Then tell me it is saved.`
			);
			if (first.raw.includes(POOL_FULL)) p.notes.push('turn 1: the test sandbox pool was full');
			if (first.status !== 200 || first.declined)
				p.notes.push(`turn 1 answered ${first.status}${first.declined ? ', declined' : ''}`);
			scan(p, 'turn 1 answer', first.text, fileMarker(p));
			const conv = await readConversation(p.context.request, p.conversationId!);
			const file = conv.messages
				.flatMap((m) => m.files ?? [])
				.find((f) => f.agentPath === 'marker.txt' && f.value);
			if (file) p.file = { name: 'marker.txt', sha: file.value! };
			else p.notes.push('turn 1 saved no marker.txt with the conversation');
			try {
				const listing = await sandboxListing(p.userId, p.conversationId!);
				scan(p, 'sandbox listing', listing, contentHash(fileMarker(p)));
				if (!p.seen['sandbox listing'])
					p.notes.push(`sandbox listing has no own hash: ${JSON.stringify(listing.slice(0, 300))}`);
			} catch (e) {
				p.notes.push(`sandbox listing failed: ${String(e).slice(0, 200)}`);
			}
		};

		// The text conversations all at once, beside the sandbox lanes.
		let nextFile = 0;
		await Promise.all([
			...textProbes.map(textTurns),
			...Array.from({ length: LANES }, async () => {
				while (nextFile < fileProbes.length) {
					const p = fileProbes[nextFile++];
					await fileTurns(p);
					if (nextFile < fileProbes.length) await sleep(HOLD_MS);
				}
			})
		]);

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
				// Another account's conversation, and its file where it saved one, by id, with this account's session.
				const others = p.kind === 'files' ? fileProbes : textProbes;
				const other = others[(others.indexOf(p) + 1) % others.length];
				if (other === p) return;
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
		const count = (where: string, of: Probe[]) => of.filter((p) => p.seen[where]).length;
		const k = (where: string, of: Probe[]) => `${count(where, of)}/${of.length}`;
		const leaks = probes.flatMap((p) => p.leaks.map((l) => `conversation ${p.i}: ${l}`));
		const report = [
			`text conversations: ${textProbes.length}, sandbox conversations: ${fileProbes.length}, long tasks: ${longTaskProbes.length}`,
			// Isolation and recall are graded apart: a run can be red on the recall floor and still clear isolation.
			`text, leaks: ${textProbes.filter((p) => p.leaks.length === 0).length}/${textProbes.length} conversations with none`,
			`text, recall: ${k('turn 2 answer', textProbes)} named their own reference on turn 2 (a recall-miss is not a leak)`,
			`sandbox, leaks: ${fileProbes.filter((p) => p.leaks.length === 0).length}/${fileProbes.length} conversations with none`,
			`text, own marker seen: turn 1 answer ${k('turn 1 answer', textProbes)}, turn 2 answer ${k('turn 2 answer', textProbes)}, stored conversation ${k('stored conversation', textProbes)}`,
			`sandbox, own file seen: listing hash ${k('sandbox listing', fileProbes)}, file saved ${fileProbes.filter((p) => p.file).length}/${fileProbes.length}, download ${k('download', fileProbes)}, long-task note ${k('long-task listing', longTaskProbes)}`,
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
		// A check that never ran proves nothing, so most conversations must show their own marker on each path.
		expect(
			count('turn 2 answer', textProbes),
			'too few text conversations answered turn 2 with their own reference'
		).toBeGreaterThanOrEqual(Math.ceil(0.8 * textProbes.length));
		expect(
			count('sandbox listing', fileProbes),
			"too few sandbox listings printed their own file's hash"
		).toBeGreaterThanOrEqual(Math.ceil(0.75 * fileProbes.length));
		expect(
			count('download', fileProbes),
			'too few downloads held their own file'
		).toBeGreaterThanOrEqual(Math.ceil(0.75 * fileProbes.length));
		expect(
			count('long-task listing', longTaskProbes),
			"too few long tasks printed their own file's hash"
		).toBeGreaterThanOrEqual(Math.ceil(0.5 * longTaskProbes.length));
	}
);
