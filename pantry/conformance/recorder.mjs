// @ts-nocheck: plain JavaScript that runs with node alone. Its tests are web/src/lib/pantry/conformance.spec.ts.

// A recording proxy. It stands between Alpha and one block's service, passes every request on unchanged,
// and remembers what went through, so a test can say whether the service was used.
//
//   node pantry/conformance/recorder.mjs --listen 8080 --upstream http://llama:8080
//
// Everything lives in memory and is gone when the process ends. It keeps message text, so use it on a
// test stack only. Headers, where keys travel, are never kept, except Host, the name Alpha called it by.

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

/** Paths under this prefix are the recorder's own. They are not recorded and never passed on. */
export const CONTROL = '/__recorder/';
const KEEP_REQUESTS = 1000;
const KEEP_BYTES = 1_000_000;

/** Collects a body for the record, up to KEEP_BYTES. */
function keeper() {
	const chunks = [];
	let size = 0;
	return {
		add(chunk) {
			if (size < KEEP_BYTES) chunks.push(chunk.subarray(0, KEEP_BYTES - size));
			size += chunk.length;
		},
		text: () => Buffer.concat(chunks).toString('utf8')
	};
}

/** The proxy as an http.Server that is not listening yet. `upstream` is an origin, such as http://llama:8080. */
export function createRecorder(upstream) {
	const target = new URL(upstream);
	if (target.pathname !== '/' || target.search)
		throw new Error(`--upstream takes an origin with no path, not ${upstream}`);
	const client = target.protocol === 'https:' ? https : http;
	const id = randomUUID();
	const requests = [];
	let total = 0;

	const control = (req, res) => {
		const name = new URL(req.url, 'http://recorder').pathname.slice(CONTROL.length);
		if (name !== 'requests') return res.writeHead(404).end();
		res.writeHead(200, { 'content-type': 'application/json' });
		// `total` is also the sequence number of the newest request, so a reader can tell what came later
		// without comparing two machines' clocks.
		res.end(JSON.stringify({ recorder: id, total, requests }));
	};

	return http.createServer((req, res) => {
		if (req.url.startsWith(CONTROL)) return control(req, res);

		// Recorded on arrival, before anything is passed on: a request that then fails still counts.
		const entry = {
			seq: ++total,
			at: new Date().toISOString(),
			method: req.method,
			host: req.headers.host,
			path: req.url,
			status: null,
			done: false,
			requestBody: '',
			responseBody: ''
		};
		requests.push(entry);
		if (requests.length > KEEP_REQUESTS) requests.shift();

		const sent = keeper();
		const received = keeper();
		const onward = client.request(
			target,
			{
				method: req.method,
				path: req.url,
				// The record needs readable text, so no compression is asked for.
				headers: { ...req.headers, host: target.host, 'accept-encoding': 'identity' }
			},
			(reply) => {
				entry.status = reply.statusCode;
				res.writeHead(reply.statusCode, reply.headers);
				reply.on('data', (chunk) => {
					received.add(chunk);
					entry.responseBody = received.text();
				});
				reply.on('end', () => (entry.done = true));
				reply.on('error', () => res.destroy());
				reply.pipe(res);
			}
		);
		onward.on('error', (err) => {
			if (res.destroyed) return void (entry.error ??= 'Alpha closed the connection first');
			entry.error = err.code ?? err.message;
			if (res.headersSent) return res.destroy();
			entry.status = 502;
			res
				.writeHead(502, { 'content-type': 'text/plain' })
				.end('recorder: the service did not answer');
		});
		req.on('data', (chunk) => sent.add(chunk));
		req.on('end', () => (entry.requestBody = sent.text()));
		res.on('close', () => onward.destroy());
		req.pipe(onward);
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({
		options: {
			listen: { type: 'string', default: '8080' },
			host: { type: 'string', default: '127.0.0.1' },
			upstream: { type: 'string' }
		}
	});
	if (!values.upstream) {
		console.error(
			'usage: recorder.mjs --upstream http://host:port [--listen 8080] [--host 127.0.0.1]'
		);
		process.exit(2);
	}
	createRecorder(values.upstream).listen(Number(values.listen), values.host, () =>
		console.log(`recording ${values.upstream} on ${values.host}:${values.listen}`)
	);
}
