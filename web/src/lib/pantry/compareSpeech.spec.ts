// Runs pantry/scripts/compare-speech.mjs as a person would, against small fake servers.

import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PANTRY_DIR } from './load';

interface Seen {
	path?: string;
	form: FormData;
}

const servers: Server[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
});

/** A server that records each upload and gives the answers in turn, repeating the last one. */
async function fake(...answers: { status?: number; body: string; delayMs?: number }[]) {
	const seen: Seen[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const form = await new Response(Buffer.concat(chunks), {
			headers: { 'content-type': req.headers['content-type'] ?? '' }
		}).formData();
		const answer = answers[Math.min(seen.length, answers.length - 1)];
		seen.push({ path: `${req.method} ${req.url}`, form });
		await new Promise((r) => setTimeout(r, answer.delayMs ?? 0));
		res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' }).end(answer.body);
	});
	servers.push(server);
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

function compare(...args: string[]) {
	return new Promise<{ code: number; out: string; err: string }>((resolve) => {
		execFile(
			process.execPath,
			[join(PANTRY_DIR, 'scripts/compare-speech.mjs'), ...args],
			(error, out, err) => resolve({ code: error ? Number(error.code) : 0, out, err })
		);
	});
}

describe('compare-speech', () => {
	it('sends both servers the same recording, in the shape dictation uses, and prints both transcripts', async () => {
		const a = await fake({ body: '{"text":" The quick brown fox.\\n"}' });
		const b = await fake({ body: '{"text":"the quick brown box"}' });
		const { code, out } = await compare('--runs', '2', a.url, 'whisper-1', `${b.url}/`, 'base.en');

		expect(code).toBe(0);
		expect(out).toContain('transcript: The quick brown fox.\n');
		expect(out).toContain('transcript: the quick brown box\n');

		expect(a.seen).toHaveLength(2);
		expect(b.seen).toHaveLength(2);
		const uploads = [];
		for (const { path, form } of [...a.seen, ...b.seen]) {
			expect(path).toBe('POST /v1/audio/transcriptions');
			expect(form.get('response_format')).toBe('json');
			const file = form.get('file') as File;
			expect(file.type).toBe('audio/wav');
			uploads.push(Buffer.from(await file.arrayBuffer()));
		}
		expect(uploads[0].subarray(0, 4).toString()).toBe('RIFF');
		for (const upload of uploads) expect(upload.equals(uploads[0])).toBe(true);
		expect(a.seen[0].form.get('model')).toBe('whisper-1');
		expect(b.seen[0].form.get('model')).toBe('base.en');
	});

	it('times each request until its answer arrives, and prints the median', async () => {
		const slowStart = await fake(
			{ body: '{"text":"hi"}', delayMs: 600 },
			{ body: '{"text":"hi"}' }
		);
		const { out } = await compare(slowStart.url, 'm');
		const [, times, median] = out.match(/seconds: (.+) \(median (.+)\)/) ?? [];
		const [first, ...rest] = times.split(', ').map(Number);
		expect(rest).toHaveLength(2);
		expect(first).toBeGreaterThanOrEqual(0.59);
		expect(Number(median)).toBeLessThan(first);
	});

	it('shows every different transcript when a server is not consistent', async () => {
		const { url } = await fake({ body: '{"text":"one"}' }, { body: '{"text":"two"}' });
		const { out } = await compare(url, 'm');
		expect(out).toContain('transcript: one\n');
		expect(out).toContain('transcript: two\n');
	});

	it.each([
		['an error status', { status: 503, body: 'model loading' }, 'HTTP 503: model loading'],
		['an answer that is not JSON', { body: '<html>' }, 'no "text" in the answer: <html>'],
		['an answer with no text', { body: '{"error":"x"}' }, 'no "text" in the answer'],
		['an empty transcript', { body: '{"text":" "}' }, 'an empty transcript']
	])('reports %s, still tries the next server, and exits 1', async (_name, answer, message) => {
		const bad = await fake(answer);
		const good = await fake({ body: '{"text":"hello"}' });
		const { code, out } = await compare(bad.url, 'm', good.url, 'm');
		expect(code).toBe(1);
		expect(out).toContain(`failed on request 1: ${message}`);
		expect(out).toContain('transcript: hello\n');
	});

	it('passes when every transcript has the expected words, whatever their case and punctuation', async () => {
		const { url } = await fake({ body: '{"text":"The quick, Brown fox jumps over a lazy dog."}' });
		const { code, out } = await compare(
			'--expect',
			'quick brown fox',
			'--expect',
			'Lazy dog!',
			url,
			'm'
		);
		expect(code).toBe(0);
		expect(out).not.toContain('failed');
	});

	it('exits 1 and names the missing words when one server hears something else', async () => {
		const good = await fake({ body: '{"text":"the quick brown fox"}' });
		// Right once, then wrong: one bad answer is enough. "foxes" is not "fox".
		const bad = await fake({ body: '{"text":"a brown fox"}' }, { body: '{"text":"brown foxes"}' });
		const { code, out } = await compare('--expect', 'brown fox', good.url, 'm', bad.url, 'm');
		expect(code).toBe(1);
		expect(out).toContain('transcript: brown foxes\n  failed: did not hear "brown fox"\n');
		expect(out.match(/did not hear/g)).toHaveLength(1);
	});

	it('says why when nothing is listening', async () => {
		const { url } = await fake({ body: '{}' });
		await new Promise((r) => servers.splice(0)[0].close(r));
		const { code, out } = await compare(url, 'm');
		expect(code).toBe(1);
		expect(out).toContain('ECONNREFUSED');
	});

	it.each([
		['no server', []],
		['an address without a model', ['http://localhost:9000/v1']],
		['expected words that hold no word', ['--expect', '?!', 'http://localhost:9000/v1', 'm']],
		['no runs', ['--runs', '0', 'http://localhost:9000/v1', 'm']],
		['a missing recording', ['--file', '/nowhere.wav', 'http://localhost:9000/v1', 'm']],
		['an unknown option', ['--url', 'http://localhost:9000/v1']]
	])('refuses %s', async (_name, args) => {
		const { code, err } = await compare(...args);
		expect(code).toBe(2);
		expect(err).toContain('usage: compare-speech.mjs');
	});
});
