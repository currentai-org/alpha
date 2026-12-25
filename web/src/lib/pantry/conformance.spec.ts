// The Off and On conformance scripts in pantry/conformance/, against a small fake Alpha and fake services.
// The recorder between them is the real one. No Docker and no network.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, profileBlocks, TESTS } from '../../../../pantry/conformance/on-off.mjs';
import { createRecorder } from '../../../../pantry/conformance/recorder.mjs';
import { loadProfile, PANTRY_DIR } from './load';

const LLAMA = 'inference.llama-cpp';
const SEARXNG = 'search.searxng';
const PAGE = { url: 'https://example.org/kernel', title: 'Kernel', content: '6.12' };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const undo of cleanups.splice(0).reverse()) await undo();
});

async function listen(server: http.Server): Promise<string> {
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	cleanups.push(() => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function bodyOf(req: http.IncomingMessage): Promise<string> {
	let body = '';
	for await (const chunk of req) body += chunk;
	return body;
}

/** llama.cpp and SearXNG in one: a streamed completion, and a search with one result. */
const fakeService = (results: unknown[] = [PAGE]) =>
	http.createServer(async (req, res) => {
		await bodyOf(req);
		if (req.url?.startsWith('/search?')) return res.end(JSON.stringify({ results }));
		if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'tiny' }] }));
		for (const content of ['Par', 'is.'])
			res.write(
				`data: ${JSON.stringify({ model: 'tiny', choices: [{ delta: { content } }] })}\n\n`
			);
		res.end('data: [DONE]\n\n');
	});

type Turn = { inputs: string; webSearchMode: string };
type Event = Record<string, unknown>;

/** An Alpha whose turns do whatever `alpha.answer` says. */
const alpha = { models: ['main'], answer: async (_: Turn): Promise<Event[]> => [], turns: 0 };
const fakeAlpha = () =>
	http.createServer(async (req, res) => {
		const body = await bodyOf(req);
		if (req.url === '/api/models')
			return res.end(JSON.stringify(alpha.models.map((id) => ({ id }))));
		if (req.url === '/conversation') {
			const known = alpha.models.includes(JSON.parse(body).model);
			res.statusCode = known ? 200 : 400;
			return res.end(JSON.stringify({ conversationId: 'c1' }));
		}
		alpha.turns++;
		const data = /name="data"\r\n\r\n(.*)\r\n/.exec(body)?.[1] ?? '';
		for (const event of await alpha.answer(JSON.parse(data)))
			res.write(`${JSON.stringify(event)}\n`);
		res.end();
	});

const chat = (service: string, content: string) =>
	fetch(`${service}/v1/chat/completions`, { method: 'POST', body: content }).then((r) => r.text());
/** What Alpha records about an answer it got from `service`. */
const from = (service: string, model = 'tiny') => ({
	type: 'routerMetadata',
	model,
	lane: new URL(service).host
});
const answered = (text: string) => ({ type: 'finalAnswer', text });

let dir: string;
let out: string;
let alphaUrl: string;
let recorder: string;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'pantry-conformance-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	out = join(dir, 'results', 'r.json');
	recorder = await listen(createRecorder(await listen(fakeService())));
	alpha.models = ['main'];
	alpha.turns = 0;
	alphaUrl = await listen(fakeAlpha());
});

const said: string[] = [];
function run(test: 'on' | 'off', block: string, ...more: string[]) {
	const args = ['--test', test, '--block', block, '--alpha', alphaUrl, '--recorder', recorder];
	return main([...args, '--out', out, '--settle', '0.05', ...more], {}, (line: string) =>
		said.push(line)
	);
}
const saved = () => JSON.parse(readFileSync(out, 'utf8'));
const result = (block: string, test: string) =>
	saved().tests.find((t: { block: string; test: string }) => t.block === block && t.test === test);

const usesLlama = async ({ inputs }: Turn) => {
	await chat(recorder, inputs);
	return [from(recorder), answered('Paris.')];
};
const usesNothing = async () => [answered('Paris, says another model.')];

describe('On', () => {
	it("passes when the answer came from the block's own service and Alpha recorded it", async () => {
		alpha.answer = usesLlama;
		expect(await run('on', LLAMA)).toBe(0);
		expect(result(LLAMA, 'on')).toMatchObject({
			outcome: 'pass',
			evidence: { turns: [{ model: 'main', answer: 'Paris.', provenance: { model: 'tiny' } }] }
		});
	});

	it('fails when the answer came from anywhere else', async () => {
		alpha.answer = async () => [from(recorder), answered('Paris.')];
		expect(await run('on', LLAMA)).toBe(1);
		expect(result(LLAMA, 'on').reason).toContain('no chat request for this turn');
	});

	it('fails when the service only did a side job, such as the title, for the turn', async () => {
		alpha.answer = async ({ inputs }) => {
			await chat(recorder, inputs);
			return [from(recorder), answered('It is Paris, according to another model.')];
		};
		expect(await run('on', LLAMA)).toBe(1);
		expect(result(LLAMA, 'on').reason).toContain('not one it gave');
	});

	it('fails when another server with the same model name answered, and the service wrote a title with the answer in it', async () => {
		const elsewhere = await listen(fakeService());
		alpha.answer = async ({ inputs }) => {
			await chat(elsewhere, inputs);
			await chat(recorder, inputs);
			return [from(elsewhere), answered('Paris.')];
		};
		expect(await run('on', LLAMA)).toBe(1);
		expect(result(LLAMA, 'on').reason).toContain(`coming from ${new URL(elsewhere).host}`);
	});

	it.each([
		['no provenance', () => [], 'no provenance'],
		['another model', () => [from(recorder, 'someone-else')], 'someone-else'],
		['no address', () => [{ type: 'routerMetadata', model: 'tiny' }], 'nowhere']
	])('fails when Alpha records %s', async (_, events, reason) => {
		alpha.answer = async ({ inputs }) => {
			await chat(recorder, inputs);
			return [...events(), answered('Paris.')];
		};
		expect(await run('on', LLAMA)).toBe(1);
		expect(result(LLAMA, 'on').reason).toContain(reason);
	});

	it('needs every model it was given to use the service', async () => {
		alpha.models = ['main', 'other'];
		let turn = 0;
		alpha.answer = async (t) => (turn++ ? usesNothing() : usesLlama(t));
		expect(await run('on', LLAMA, '--model', 'main', '--model', 'other')).toBe(1);
		expect(result(LLAMA, 'on').reason).toMatch(/^other: /);
	});

	const searches =
		(engine: string, url = PAGE.url) =>
		async () => {
			await fetch(`${recorder}/search?q=kernel&format=json`).then((r) => r.text());
			return [{ type: 'webSearch', sources: [{ engine, url }] }, answered('It is 6.12 [1].')];
		};

	it('passes for search when the answer cites a page the service returned', async () => {
		alpha.answer = searches('SearXNG');
		expect(await run('on', SEARXNG)).toBe(0);
	});

	it.each([
		['the same page through another engine', 'Wikipedia', PAGE.url],
		['a page the service never returned', 'SearXNG', 'https://example.org/other']
	])('fails for search when the answer cites %s', async (_, engine, url) => {
		alpha.answer = searches(engine, url);
		expect(await run('on', SEARXNG)).toBe(1);
	});

	it('fails for search when the service was asked but found nothing', async () => {
		recorder = await listen(createRecorder(await listen(fakeService([]))));
		alpha.answer = searches('SearXNG');
		expect(await run('on', SEARXNG)).toBe(1);
		expect(result(SEARXNG, 'on').reason).toContain('no results');
	});
});

describe('Off', () => {
	beforeEach(async () => {
		alpha.answer = usesLlama;
		expect(await run('on', LLAMA)).toBe(0);
		alpha.turns = 0;
		alpha.answer = usesNothing;
	});

	it('passes when turns were answered and no request reached the service', async () => {
		expect(await run('off', LLAMA)).toBe(0);
		expect(result(LLAMA, 'off')).toMatchObject({ outcome: 'pass', evidence: { requests: 0 } });
		// One new chat, and the chat from On carried on.
		expect(alpha.turns).toBe(2);
	});

	it('fails on any request at all, even one that is not a chat turn', async () => {
		alpha.answer = async () => {
			await fetch(`${recorder}/v1/models`).then((r) => r.text());
			return usesNothing();
		};
		expect(await run('off', LLAMA)).toBe(1);
		expect(result(LLAMA, 'off').evidence.reached[0]).toMatchObject({ path: '/v1/models' });
	});

	it('fails on a request that comes after the answer', async () => {
		alpha.answer = async () => {
			setTimeout(() => fetch(`${recorder}/v1/models`).then((r) => r.text()), 100);
			return usesNothing();
		};
		expect(await run('off', LLAMA, '--settle', '0.5')).toBe(1);
	});

	it('fails, and is not "not run", when a request got through and the turn then broke', async () => {
		alpha.answer = async ({ inputs }) => {
			await chat(recorder, inputs);
			return [{ type: 'status', status: 'error', message: 'broken' }];
		};
		expect(await run('off', LLAMA)).toBe(1);
	});

	it('is not run when Alpha answered nothing, since silence then proves nothing', async () => {
		alpha.answer = async () => [{ type: 'status', status: 'error', message: 'no model' }];
		expect(await run('off', LLAMA)).toBe(2);
		expect(result(LLAMA, 'off')).toMatchObject({ outcome: 'not_run', evidence: { requests: 0 } });
	});

	it('is not run when the recorder is not the one On passed through', async () => {
		recorder = await listen(createRecorder(await listen(fakeService())));
		expect(await run('off', LLAMA)).toBe(2);
		expect(result(LLAMA, 'off').reason).toContain('restarted');
	});

	it('is not run when On has not passed', async () => {
		expect(await run('off', SEARXNG)).toBe(2);
		expect(result(SEARXNG, 'off').outcome).toBe('not_run');
	});

	it('is cleared when On runs again', async () => {
		expect(await run('off', LLAMA)).toBe(0);
		await run('on', LLAMA);
		expect(result(LLAMA, 'off').outcome).toBe('not_run');
	});
});

it('search Off is not run when Alpha never tried to search', async () => {
	alpha.answer = async () => {
		await fetch(`${recorder}/search?q=kernel`).then((r) => r.text());
		return [
			{ type: 'webSearch', sources: [{ engine: 'SearXNG', url: PAGE.url }] },
			answered('6.12')
		];
	};
	expect(await run('on', SEARXNG)).toBe(0);
	alpha.answer = usesNothing;
	expect(await run('off', SEARXNG)).toBe(2);
	alpha.answer = async () => [{ type: 'searchAttempt', searched: true }, answered('No idea.')];
	expect(await run('off', SEARXNG)).toBe(0);
});

describe('search Off, with nothing at the recorder', () => {
	const cites = (engine: string) => async () => [
		{ type: 'webSearch', sources: [{ engine, url: PAGE.url }] },
		answered('It is 6.12 [1].')
	];

	beforeEach(async () => {
		alpha.answer = async () => {
			await fetch(`${recorder}/search?q=kernel`).then((r) => r.text());
			return cites('SearXNG')();
		};
		expect(await run('on', SEARXNG)).toBe(0);
	});

	it.each([
		['the new chat', 0],
		['the chat carried on from On', 1]
	])('fails when an answer in %s cites a SearXNG source', async (_, citing) => {
		let turn = 0;
		alpha.answer = async () => cites(turn++ === citing ? 'SearXNG' : 'Wikipedia')();
		expect(await run('off', SEARXNG)).toBe(1);
		expect(result(SEARXNG, 'off')).toMatchObject({ outcome: 'fail', evidence: { requests: 0 } });
		expect(result(SEARXNG, 'off').reason).toContain(PAGE.url);
	});

	it('passes when the answers cite only other engines', async () => {
		alpha.answer = cites('Wikipedia');
		expect(await run('off', SEARXNG)).toBe(0);
	});
});

describe('the result file', () => {
	it('starts with every test not run, and lists every other block in the profile as not covered', async () => {
		alpha.answer = usesLlama;
		await run('on', LLAMA);
		const { tests, not_covered, date } = saved();
		expect(date).toMatch(/^\d{4}-\d\d-\d\d$/);
		expect(tests).toHaveLength(Object.keys(TESTS).length * 2);
		expect(tests.filter((t: { outcome: string }) => t.outcome === 'pass')).toHaveLength(1);
		const named = [...Object.keys(TESTS), ...not_covered.map((b: { block: string }) => b.block)];
		expect(named.sort()).toEqual(Object.keys(loadProfile('local-inference-demo').flags).sort());
	});

	it.each(['alpha', 'recorder'])(
		'replaces an older pass with "not run" when the %s cannot be reached',
		async (gone) => {
			alpha.answer = usesLlama;
			expect(await run('on', LLAMA)).toBe(0);
			expect(await run('on', LLAMA, `--${gone}`, 'http://127.0.0.1:1')).toBe(2);
			expect(result(LLAMA, 'on').outcome).toBe('not_run');
		}
	);

	it.each([
		['not JSON', '{"tests": ['],
		['empty of results', 'null'],
		['without this test', '{"profile":"local-inference-demo","notes":[],"tests":[]}']
	])('is left alone, and the exit code is 2, when it is %s', async (_, text) => {
		mkdirSync(join(dir, 'results'));
		writeFileSync(out, text);
		alpha.answer = usesLlama;
		expect(await run('on', LLAMA)).toBe(2);
		expect(readFileSync(out, 'utf8')).toBe(text);
		expect(alpha.turns).toBe(0);
	});

	it('never holds a password from the recorder address, and neither does what is printed', async () => {
		said.length = 0;
		const address = recorder.replace('//', '//someone:do-not-keep@');
		expect(await run('on', LLAMA, '--recorder', address)).toBe(2);
		expect(said.join()).toContain('no user name or password');
		expect(said.join()).not.toContain('do-not-keep');
		expect(existsSync(out)).toBe(false);
	});

	it('has no entry for a block without a test', async () => {
		expect(await run('on', 'speech.tts')).toBe(2);
	});

	it('reads the profile as the Pantry loader does', () => {
		const yaml = readFileSync(join(PANTRY_DIR, 'profiles', 'local-inference-demo.yaml'), 'utf8');
		expect(profileBlocks(yaml)).toEqual(loadProfile('local-inference-demo').flags);
	});
});

describe('the recorder', () => {
	const record = async () =>
		(await fetch(`${recorder}/__recorder/requests`).then((r) => r.json())) as {
			total: number;
			requests: Record<string, unknown>[];
		};

	it('passes a request on unchanged and keeps both bodies, but no header except Host', async () => {
		const reply = await fetch(`${recorder}/v1/chat/completions`, {
			method: 'POST',
			headers: { authorization: 'Bearer do-not-keep' },
			body: 'hello'
		}).then((r) => r.text());
		const { total, requests } = await record();
		expect(total).toBe(1);
		expect(requests[0]).toMatchObject({
			host: new URL(recorder).host,
			requestBody: 'hello',
			responseBody: reply,
			status: 200
		});
		expect(JSON.stringify(requests)).not.toContain('do-not-keep');
	});

	it('counts a request even when the service is down', async () => {
		recorder = await listen(createRecorder('http://127.0.0.1:1'));
		expect((await fetch(`${recorder}/search?q=x`)).status).toBe(502);
		expect((await record()).total).toBe(1);
	});
});
