#!/usr/bin/env node
// Sends one short recording to one or more OpenAI-compatible speech-to-text servers, one after another, and
// prints each server's transcript and how long it took. The request is the one Alpha's dictation sends with
// TRANSCRIPTION_API=openai (web/src/routes/chat/api/transcribe/+server.ts). Needs Node 22, nothing else.
// speech-servers.md, beside this file, says how to start the two servers it was written for.
//
//   node compare-speech.mjs [--file recording.wav] [--runs 3] [--expect words ...]
//     <base url> <model> [<base url> <model> ...]
//
// A base URL is what TRANSCRIPTION_BASE_URL holds, such as http://localhost:9000/v1. The first request to a
// server can include loading its model, so every time is printed, and the median beside them.
// --expect names words every transcript must contain, in that order and next to each other, whatever their
// case and punctuation. Repeat it for words that are not together: --expect "brown fox" --expect "lazy dog".
// Without it, any words count as an answer. A language written without spaces needs whole sentences.
// Exits 1 if any request fails, returns no words or lacks expected ones, 2 on a usage error.

import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// espeak-ng reading "The quick brown fox jumps over the lazy dog.", made for Alpha's own tests, so no
// person's voice is in it and it carries this repository's licence.
const RECORDING = fileURLToPath(
	new URL('../../web/e2e/scenarios/fixtures/dictation-phrase.wav', import.meta.url)
);
const TIMEOUT_MS = 120_000;
const TYPES = {
	'.wav': 'audio/wav',
	'.webm': 'audio/webm',
	'.ogg': 'audio/ogg',
	'.flac': 'audio/flac',
	'.mp3': 'audio/mpeg',
	'.mp4': 'audio/mp4'
};

function usage(message) {
	console.error(message);
	console.error(
		'usage: compare-speech.mjs [--file recording.wav] [--runs 3] [--expect words ...] <base url> <model> [<base url> <model> ...]'
	);
	process.exit(2);
}

let args;
try {
	args = parseArgs({
		allowPositionals: true,
		options: {
			file: { type: 'string', default: RECORDING },
			runs: { type: 'string', default: '3' },
			expect: { type: 'string', multiple: true, default: [] }
		}
	});
} catch (e) {
	usage(e.message);
}
const { file, runs: runsText, expect } = args.values;
const runs = Number(runsText);
if (!Number.isInteger(runs) || runs < 1) usage(`--runs must be a whole number above 0, not ${runsText}`);
if (expect.some((words) => !normalise(words).trim())) usage('--expect needs at least one word');
const pairs = args.positionals;
if (pairs.length === 0 || pairs.length % 2) usage('give each server as a base URL and a model');
const type = TYPES[extname(file).toLowerCase()];
if (!type) usage(`${file}: the recording must be one of ${Object.keys(TYPES).join(' ')}`);
const audio = await readFile(file).catch((e) => usage(e.message));

/** Lower-case words with one space around each, so a phrase matches whole words only. */
function normalise(text) {
	return ` ${(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(' ')} `;
}

/** One request: the transcript, and the seconds from sending the recording to having read the answer. */
async function transcribe(url, model) {
	const form = new FormData();
	form.append('file', new Blob([audio], { type }), basename(file));
	form.append('model', model);
	form.append('response_format', 'json');
	const started = performance.now();
	const response = await fetch(url, {
		method: 'POST',
		body: form,
		signal: AbortSignal.timeout(TIMEOUT_MS)
	});
	const body = await response.text();
	const seconds = (performance.now() - started) / 1000;
	if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
	let text;
	try {
		text = JSON.parse(body).text;
	} catch {
		// Not JSON: reported below with the body.
	}
	if (typeof text !== 'string') throw new Error(`no "text" in the answer: ${body.slice(0, 300)}`);
	if (!text.trim()) throw new Error('an empty transcript');
	return { text: text.trim(), seconds };
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

console.log(`recording: ${basename(file)}, ${audio.length} bytes, sent ${runs} times to each server`);
for (let i = 0; i < pairs.length; i += 2) {
	const [base, model] = [pairs[i], pairs[i + 1]];
	console.log(`\n${base} (${model})`);
	const seconds = [];
	const texts = new Set();
	try {
		const url = `${base.replace(/\/+$/, '')}/audio/transcriptions`;
		for (let run = 0; run < runs; run++) {
			const result = await transcribe(url, model);
			seconds.push(result.seconds);
			texts.add(result.text);
		}
	} catch (e) {
		// fetch puts the useful part, such as ECONNREFUSED, in `cause`.
		console.log(`  failed on request ${seconds.length + 1}: ${e.cause?.message || e.cause?.code || e.message}`);
		process.exitCode = 1;
	}
	for (const text of texts) {
		console.log(`  transcript: ${text}`);
		const missing = expect.filter((words) => !normalise(text).includes(normalise(words)));
		if (missing.length) {
			console.log(`  failed: did not hear ${missing.map((words) => `"${words}"`).join(', ')}`);
			process.exitCode = 1;
		}
	}
	if (seconds.length) {
		const times = seconds.map((s) => s.toFixed(2)).join(', ');
		console.log(`  seconds: ${times} (median ${median(seconds).toFixed(2)})`);
	}
}
