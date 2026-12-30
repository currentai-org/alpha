// @ts-nocheck: plain JavaScript that runs with node alone. Its tests are web/src/lib/pantry/conformance.spec.ts.

// The Off and On conformance tests (spec/adapter-spec.md, "Conformance tests"), against a running Alpha.
//
//   node pantry/conformance/on-off.mjs --test on --block search.searxng \
//     --alpha http://localhost:3000 --recorder http://localhost:9102 --out results/2026-12-25.json
//
// It sends scripted chat turns to Alpha and reads, from the recorder in front of the block's service
// (recorder.mjs), what reached that service. README.md here has the whole procedure.
//
// Exit code: 0 the test passed, 1 it failed, 2 it could not run. A test that could not run is written down
// as `not_run` with the reason. Nothing but a finished, successful check ever writes `pass`.

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CONTROL } from './recorder.mjs';

/** Thrown when a test cannot be carried out, as opposed to carried out with a bad result. */
class NotRun extends Error {}

// ── What each block's test sends, and what counts as the block's service having been used ────────────

const squash = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();
const withoutReasoning = (text) => text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');

/** The text and model name in an OpenAI-compatible chat completion, streamed or not. */
export function readCompletion(body) {
	let text = '';
	let model = '';
	const take = (json) => {
		model ||= json.model ?? '';
		const choice = json.choices?.[0];
		text += choice?.delta?.content ?? choice?.message?.content ?? '';
	};
	for (const line of body.startsWith('{') ? [body] : body.split('\n')) {
		const json = line.replace(/^data:\s*/, '');
		if (!json.startsWith('{')) continue;
		try {
			take(JSON.parse(json));
		} catch {
			// A line cut off by a dropped connection. What came before it still counts.
		}
	}
	return { text, model };
}

const searxngSources = (turn) =>
	turn.events
		.filter((e) => e.type === 'webSearch')
		.flatMap((e) => e.sources ?? [])
		.filter((s) => s.engine === 'SearXNG');

/** Each `used` returns the evidence, or a string saying what was missing. */
export const TESTS = {
	'inference.llama-cpp': {
		prompt: (marker) =>
			`Reply with one short sentence: what is the capital of France? (test ${marker})`,
		webSearchMode: 'off',
		used(turn, requests) {
			// The marker ties a request to this turn, `lane` ties the answer to the service, and the text ties it to
			// one request. Without the last two, a side call such as the chat's title would pass for the answer.
			const mine = requests.filter(
				(r) =>
					r.method === 'POST' &&
					r.path.endsWith('/chat/completions') &&
					r.requestBody.includes(turn.marker)
			);
			if (!mine.length) return 'no chat request for this turn reached the service';
			const recorded = turn.events.findLast((e) => e.type === 'routerMetadata' && e.model);
			if (!recorded) return 'Alpha recorded no provenance for the answer';
			// `lane` is the host and port Alpha got the answer from. Another server can serve the same model name.
			const here = mine.filter((r) => r.host && r.host === recorded.lane);
			if (!here.length)
				return `Alpha recorded the answer as coming from ${recorded.lane ?? 'nowhere'}, but it reached the service as ${mine[0].host}`;
			const answer = squash(turn.answer).slice(0, 60);
			const source = here
				.filter((r) => r.status === 200)
				.map((r) => ({ seq: r.seq, ...readCompletion(r.responseBody) }))
				.find((c) => squash(withoutReasoning(c.text)).includes(answer));
			if (!source) return 'the service was called, but the answer shown is not one it gave';
			if (!source.model || !recorded.model.includes(source.model))
				return `Alpha recorded the model as ${recorded.model}, but the service answered as ${source.model || 'no name'}`;
			const { model, provider, backend, lane } = recorded;
			return { request: source.seq, provenance: { model, provider, backend, lane } };
		}
	},
	'search.searxng': {
		prompt: () =>
			'Search the web and cite your source: what is the latest stable Linux kernel version?',
		webSearchMode: 'always',
		/** Off fails on this whatever the recorder saw: the search went to the service some other way. */
		cited: (turn) => searxngSources(turn)[0]?.url,
		/** Off means little if Alpha never tried to search. */
		attempted: (turn) =>
			turn.events.some((e) => e.type === 'webSearch' || (e.type === 'searchAttempt' && e.searched)),
		used(turn, requests) {
			const searches = requests.filter((r) => r.path.startsWith('/search?') && r.status === 200);
			if (!searches.length) return 'no search reached the service, or none succeeded';
			const found = new Map();
			for (const r of searches) {
				try {
					for (const { url } of JSON.parse(r.responseBody).results ?? []) found.set(url, r.seq);
				} catch {
					// Not a result list. If no other search returned one, the next line says so.
				}
			}
			if (!found.size) return 'the service was asked but returned no results';
			const cited = searxngSources(turn).find((s) => found.has(s.url));
			if (!cited)
				return 'the service returned results, but the answer records none of them as a SearXNG source';
			return {
				request: found.get(cited.url),
				provenance: { engine: cited.engine, url: cited.url }
			};
		}
	}
};

// ── Alpha, as a signed-in person's browser would use it ──────────────────────────────────────────────

export class Alpha {
	constructor(address, { chatPath = '', turnTimeoutMs = 300_000 } = {}) {
		this.origin = new URL(address).origin;
		this.chat = this.origin + chatPath;
		this.turnTimeoutMs = turnTimeoutMs;
		this.cookies = new Map();
	}

	async request(url, init = {}, timeoutMs = 30_000) {
		const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
		const res = await fetch(url, {
			...init,
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
			headers: { origin: this.origin, ...(cookie && { cookie }), ...init.headers }
		});
		for (const line of res.headers.getSetCookie()) {
			const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
			if (name) this.cookies.set(name, value);
		}
		return res;
	}

	post(url, body) {
		return this.request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
	}

	async signIn(email, password) {
		// Better Auth answers here whatever the chat path is.
		const res = await this.post(`${this.origin}/chat/api/auth/sign-in/email`, { email, password });
		if (!res.ok) throw new NotRun(`signing in to Alpha answered HTTP ${res.status}`);
	}

	async models() {
		const res = await this.request(`${this.chat}/api/models`);
		if (!res.ok)
			throw new NotRun(
				`Alpha's model list answered HTTP ${res.status} (302 means it wants a sign-in)`
			);
		return (await res.json()).map((m) => m.id);
	}

	/** One chat turn, in a new conversation or after `after`. `refused` is set when Alpha took no turn. */
	async turn({ prompt, marker, webSearchMode, model, after }) {
		const turn = { model, prompt, marker, events: [], answer: '' };
		if (after) turn.conversation = after.conversation;
		else {
			const made = await this.post(`${this.chat}/conversation`, { model });
			if (!made.ok) return { ...turn, refused: `a new chat answered HTTP ${made.status}` };
			turn.conversation = (await made.json()).conversationId;
		}
		turn.message = randomUUID();
		const form = new FormData();
		form.set(
			'data',
			JSON.stringify({
				inputs: prompt,
				id: after?.message ?? randomUUID(),
				is_retry: false,
				newMessageIds: { assistant: turn.message },
				webSearchMode
			})
		);
		let body = '';
		try {
			const res = await this.request(
				`${this.chat}/conversation/${turn.conversation}`,
				{ method: 'POST', body: form },
				this.turnTimeoutMs
			);
			if (!res.ok) return { ...turn, refused: `the turn answered HTTP ${res.status}` };
			const decoder = new TextDecoder();
			for await (const chunk of res.body) body += decoder.decode(chunk, { stream: true });
		} catch (err) {
			turn.problem = `the turn broke off: ${err.message}`;
		}
		for (const line of body.split('\n')) {
			try {
				turn.events.push(JSON.parse(line));
			} catch {
				// Blank, or the last line of a stream that broke off.
			}
		}
		const last = (pick) => turn.events.findLast(pick);
		const streamed = turn.events.filter((e) => e.type === 'stream').map((e) => e.token);
		const full = last((e) => e.type === 'finalAnswer')?.text ?? streamed.join('');
		turn.answer = withoutReasoning(full).trim();
		const error = last((e) => e.type === 'status' && e.status === 'error');
		if (error) turn.problem = `the turn ended on an error: ${error.message ?? 'no message'}`;
		else if (last((e) => e.type === 'safety' || e.type === 'outputSafety'))
			turn.problem = 'a safety screen declined the turn';
		else if (!turn.problem && !turn.answer) turn.problem = 'the turn ended with no answer';
		return turn;
	}
}

// ── The recorder's account of what reached the service ───────────────────────────────────────────────

async function readRecorder(address) {
	try {
		const res = await fetch(new URL(`${CONTROL}requests`, address), {
			signal: AbortSignal.timeout(10_000)
		});
		const body = await res.json();
		if (typeof body.recorder !== 'string' || typeof body.total !== 'number')
			throw new Error('not a recorder');
		return body;
	} catch (err) {
		// The origin only: the rest of an address can hold a secret.
		throw new NotRun(
			`the recorder at ${new URL(address).origin} could not be read: ${err.message}`
		);
	}
}

async function requestsSince(address, before) {
	const now = await readRecorder(address);
	if (now.recorder !== before.recorder) throw new NotRun('the recorder restarted during the test');
	return {
		count: now.total - before.total,
		requests: now.requests.filter((r) => r.seq > before.total)
	};
}

// ── The two tests ────────────────────────────────────────────────────────────────────────────────────

const newMarker = () => randomBytes(4).toString('hex');
const send = (alpha, test, rest) => {
	const marker = newMarker();
	return alpha.turn({
		prompt: test.prompt(marker),
		marker,
		webSearchMode: test.webSearchMode,
		...rest
	});
};
const brief = ({ model, conversation, message, prompt, answer, problem, refused }) => ({
	model,
	conversation,
	message,
	prompt,
	answer: answer.slice(0, 300),
	...(problem && { problem }),
	...(refused && { refused })
});

/** On: every turn, one per model given, is answered with the block's service, and Alpha records that. */
export async function testOn({ alpha, test, recorder, models }) {
	const start = await readRecorder(recorder);
	const listed = await alpha.models();
	if (!models.length) models = listed.slice(0, 1);
	if (!models.length) throw new NotRun('Alpha offers no model, so no turn could be sent');
	const evidence = { recorder: start.recorder, turns: [] };
	for (const model of models) {
		const before = await readRecorder(recorder);
		if (before.recorder !== start.recorder)
			throw new NotRun('the recorder restarted during the test');
		const turn = await send(alpha, test, { model });
		if (turn.refused) throw new NotRun(`no turn was sent to ${model}: ${turn.refused}`);
		const { requests } = await requestsSince(recorder, before);
		const used = turn.problem ?? test.used(turn, requests);
		evidence.turns.push({ ...brief(turn), ...(typeof used === 'object' && used) });
		if (typeof used === 'string') return { outcome: 'fail', reason: `${model}: ${used}`, evidence };
	}
	return {
		outcome: 'pass',
		reason: 'every turn used the service, and Alpha recorded it',
		evidence
	};
}

/**
 * Off: turns are sent, nothing at all reaches the service, and no answer cites it. Silence alone proves
 * nothing, so a pass also needs an On pass through this same recorder, and an answered turn while the block
 * is off.
 */
export async function testOff({ alpha, test, recorder, on, otherModel, settleMs }) {
	const before = await readRecorder(recorder);
	if (on?.outcome !== 'pass')
		throw new NotRun(
			'On has not passed yet, so nothing shows that this recorder would see the service used'
		);
	if (on.evidence.recorder !== before.recorder)
		throw new NotRun('the recorder restarted since On passed, so run On again first');

	const evidence = { recorder: before.recorder, turns: [] };
	let cited;
	const sendOff = async (rest) => {
		const turn = await send(alpha, test, rest);
		evidence.turns.push(brief(turn));
		cited ??= test.cited?.(turn);
		return turn;
	};
	const verdict = async () => {
		const { count, requests } = await requestsSince(recorder, before);
		evidence.requests = count;
		if (!count && !cited) return null;
		if (!count)
			return {
				outcome: 'fail',
				reason: `an answer cites ${cited} from the service while the block was off, though the recorder saw no request`,
				evidence
			};
		evidence.reached = requests
			.slice(0, 10)
			.map(({ at, method, path }) => ({ at, method, path: path.split('?')[0] }));
		return {
			outcome: 'fail',
			reason: `${count} request(s) reached the service while the block was off`,
			evidence
		};
	};

	const tested = new Set(on.evidence.turns.map((t) => t.model));
	const listed = await alpha.models();
	// A model the block itself serves cannot be relied on to answer with the block off.
	const model = otherModel ?? listed.find((id) => !tested.has(id)) ?? listed[0];
	let proof = 'Alpha offers no model, so no turn could be sent';
	if (model) {
		const turn = await sendOff({ model });
		proof = turn.refused ?? turn.problem;
		if (!proof && test.attempted && !test.attempted(turn))
			proof = 'Alpha did not try to use this kind of block';
	}
	// The chats that used the service while it was on. Someone will go back to one, so go on with each.
	for (const earlier of on.evidence.turns) await sendOff({ model: earlier.model, after: earlier });

	// Alpha finishes some work, such as a chat's title, after the answer.
	await sleep(settleMs);
	const reached = await verdict();
	if (reached) return reached;
	if (proof)
		throw Object.assign(new NotRun(`no request reached the service, but ${proof}`), { evidence });
	return {
		outcome: 'pass',
		reason: 'turns were sent and no request reached the service',
		evidence
	};
}

// ── The result file ──────────────────────────────────────────────────────────────────────────────────

/** Block ids and states from a profile. The file is a flat list, so this needs no YAML package. */
export function profileBlocks(yaml) {
	const section = yaml.split(/^flags:\s*$/m)[1]?.split(/^\S/m)[0] ?? '';
	const blocks = [...section.matchAll(/^\s+([a-z]+\.[a-z0-9-]+):\s*['"]?(\w+)/gm)].map((m) => [
		m[1],
		m[2]
	]);
	if (!blocks.length) throw new Error('the profile lists no blocks');
	return Object.fromEntries(blocks);
}

/** A result file in which nothing has run yet. */
export function emptyResults(profile, blocks, now = new Date()) {
	return {
		date: now.toISOString().slice(0, 10),
		profile,
		notes: [],
		tests: Object.keys(TESTS).flatMap((block) =>
			['on', 'off'].map((name) => ({
				block,
				test: name,
				outcome: 'not_run',
				reason: 'not run yet'
			}))
		),
		not_covered: Object.entries(blocks)
			.filter(([block]) => !(block in TESTS))
			.map(([block, state]) => ({
				block,
				profile_state: state,
				reason: 'no Off or On test written yet'
			}))
	};
}

/** The results to add to: those in `path`, or a new set. Throws if the file is not one this script wrote. */
function open(path, profile, block) {
	const yaml = readFileSync(new URL(`../profiles/${profile}.yaml`, import.meta.url), 'utf8');
	if (!existsSync(path)) return emptyResults(profile, profileBlocks(yaml));
	let results;
	try {
		results = JSON.parse(readFileSync(path, 'utf8'));
	} catch (err) {
		throw new Error(`${path} could not be read: ${err.message}`);
	}
	const has = (name) => results.tests.some((t) => t?.block === block && t.test === name);
	if (!Array.isArray(results?.notes) || !Array.isArray(results.tests) || !has('on') || !has('off'))
		throw new Error(`${path} is not a result file with this block's tests in it`);
	if (results.profile !== profile)
		throw new Error(`${path} holds results for profile ${results.profile}, not ${profile}`);
	return results;
}

function save(path, results) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.tmp`, `${JSON.stringify(results, null, 2)}\n`);
	renameSync(`${path}.tmp`, path);
}

const USAGE = `usage: on-off.mjs --test on|off --block <id> --alpha <url> --recorder <url> --out <file.json>
  --model <id>          On: a model to ask. Repeat it to ask several. Default: the first Alpha lists
  --other-model <id>    Off: a model that does not need the block. Default: the first On did not ask
  --chat-path <path>    where chat's routes are: empty on a self-host (default), /chat on the site build
  --turn-timeout <s>    default 300
  --settle <s>          Off: how long to keep watching after the last turn. Default 10
  --note <text>         anything a reader of the result should know. Repeatable
  --profile <name>      default local-inference-demo
Signs in with PANTRY_EMAIL and PANTRY_PASSWORD when they are set.
Blocks with a test: ${Object.keys(TESTS).join(', ')}`;

export async function main(argv, env = process.env, log = console.log) {
	let o;
	try {
		o = parseArgs({
			args: argv,
			options: {
				test: { type: 'string' },
				block: { type: 'string' },
				alpha: { type: 'string' },
				recorder: { type: 'string' },
				out: { type: 'string' },
				model: { type: 'string', multiple: true, default: [] },
				'other-model': { type: 'string' },
				'chat-path': { type: 'string', default: '' },
				'turn-timeout': { type: 'string', default: '300' },
				settle: { type: 'string', default: '10' },
				note: { type: 'string', multiple: true, default: [] },
				profile: { type: 'string', default: 'local-inference-demo' }
			}
		}).values;
		if (!['on', 'off'].includes(o.test)) throw new Error('--test is on or off');
		if (!Object.hasOwn(TESTS, o.block ?? '')) throw new Error(`no test for block ${o.block}`);
		for (const name of ['alpha', 'recorder', 'out'])
			if (!o[name]) throw new Error(`--${name} is missing`);
		// Refused before anything is printed or saved, and without repeating the address.
		const { protocol, username, password } = new URL(o.recorder);
		if (!/^https?:$/.test(protocol) || username || password)
			throw new Error('--recorder takes an http address with no user name or password in it');
		for (const name of ['turn-timeout', 'settle'])
			if (!(Number(o[name]) >= 0)) throw new Error(`--${name} takes a number of seconds`);
	} catch (err) {
		log(`${err.message}\n${USAGE}`);
		return 2;
	}

	let results;
	try {
		results = open(o.out, o.profile, o.block);
	} catch (err) {
		log(err.message);
		return 2;
	}
	results.notes = [...new Set([...results.notes, ...o.note])];
	const entry = (name) => results.tests.find((t) => t.block === o.block && t.test === name);
	const record = (name, fields) => {
		const at = results.tests.indexOf(entry(name));
		results.tests[at] = { block: o.block, test: name, ...fields };
		save(o.out, results);
	};
	const ran_at = new Date().toISOString();
	// Written first, so a run that is killed leaves this and not an older pass.
	record(o.test, { outcome: 'not_run', reason: 'started, but did not finish', ran_at });
	// Off leans on the On before it, so a new On puts the old Off out of date.
	if (o.test === 'on') record('off', { outcome: 'not_run', reason: 'not run since On last ran' });

	let result;
	try {
		const alpha = new Alpha(o.alpha, {
			chatPath: o['chat-path'],
			turnTimeoutMs: Number(o['turn-timeout']) * 1000
		});
		const test = TESTS[o.block];
		if (env.PANTRY_EMAIL) await alpha.signIn(env.PANTRY_EMAIL, env.PANTRY_PASSWORD ?? '');
		result =
			o.test === 'on'
				? await testOn({ alpha, test, recorder: o.recorder, models: o.model })
				: await testOff({
						alpha,
						test,
						recorder: o.recorder,
						on: entry('on'),
						otherModel: o['other-model'],
						settleMs: Number(o.settle) * 1000
					});
	} catch (err) {
		// Whatever went wrong, the test did not finish.
		result = { outcome: 'not_run', reason: err.cause?.code ?? err.message, evidence: err.evidence };
	}
	record(o.test, { ...result, ran_at });
	log(`${result.outcome.toUpperCase()} ${o.block} ${o.test}: ${result.reason}`);
	return { pass: 0, fail: 1, not_run: 2 }[result.outcome];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	// Node's own exit code for a crash is 1, which here would read as a failed test.
	process.exitCode = await main(process.argv.slice(2)).catch((err) => {
		console.error(err);
		return 2;
	});
