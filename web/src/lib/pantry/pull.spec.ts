// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PANTRY_DIR, loadProfile } from './load';
import { formatBytes, leftOut, planItems, pull, type Fetch } from './pull';
import { main } from './pullCli';
import { loadRelease, Release } from './release';
import type { Profile } from './schema';

// Small made-up files behind a local server that stands in for every upstream: a registry that wants a
// token, as the real ones do, and a file host.

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const AMD = 'linux/amd64' as const;
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

const MODEL = Buffer.from('a model, honest. '.repeat(500));
const LAYER = Buffer.from('a layer '.repeat(100));
const ARM_LAYER = Buffer.from('an arm layer');
const describeBlob = (data: Buffer, mediaType = 'application/octet-stream') => ({
	mediaType,
	digest: `sha256:${sha(data)}`,
	size: data.length
});
const CONFIG = json({ architecture: 'amd64', os: 'linux' });
const manifestOf = (layer: Buffer) =>
	json({ schemaVersion: 2, config: describeBlob(CONFIG), layers: [describeBlob(layer)] });
const AMD_MANIFEST = manifestOf(LAYER);
const ARM_MANIFEST = manifestOf(ARM_LAYER);
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const INDEX = json({
	schemaVersion: 2,
	manifests: [
		{
			...describeBlob(ARM_MANIFEST, OCI_MANIFEST),
			platform: { os: 'linux', architecture: 'arm64' }
		},
		{
			...describeBlob(AMD_MANIFEST, OCI_MANIFEST),
			platform: { os: 'linux', architecture: 'amd64' }
		}
	]
});

const release = (change: { files?: object[]; images?: object[]; unknown?: string[] } = {}) =>
	Release.parse({
		release: '2027.01',
		status: 'draft',
		download_bytes: {},
		blocks: {
			'a.x': {
				version: '1',
				license: { id: 'MIT' },
				images: [
					{
						image: 'registry.example/team/app',
						version: '1',
						digest: `sha256:${sha(INDEX)}`,
						bytes: { [AMD]: CONFIG.length + LAYER.length }
					}
				],
				files: [
					{
						name: 'm.gguf',
						url: 'https://files.example/m.gguf',
						sha256: sha(MODEL),
						bytes: MODEL.length
					}
				],
				...change
			},
			'a.off': { version: '1', license: { id: 'MIT' }, images: [], files: [] }
		}
	});
const profile: Profile = {
	pantry: '2027.01',
	base: 'alpha',
	flags: { 'a.x': 'dark', 'a.off': 'off' }
};

let server: Server;
let dir: string;
/** What the stand-in serves, by host and path. A test changes a copy. */
let served: Map<string, Buffer>;
/** Every request, with its Range header when it had one. */
let requests: string[];
/** Paths whose next answer breaks off after this many bytes. */
let breakAfter: Map<string, number>;
let ignoreRange: boolean;

const fetchLocal: Fetch = (url, init) => {
	const { host, pathname, search } = new URL(url);
	const { port } = server.address() as AddressInfo;
	return fetch(`http://127.0.0.1:${port}/${host}${pathname}${search}`, init);
};

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = req.url!.slice(1);
		const range = req.headers.range;
		requests.push(range ? `${path} ${range}` : path);
		if (path.startsWith('auth.example/token')) {
			res.end(JSON.stringify({ token: 'anyone' }));
			return;
		}
		if (path.startsWith('registry.example/') && req.headers.authorization !== 'Bearer anyone') {
			res.writeHead(401, {
				'www-authenticate': 'Bearer realm="https://auth.example/token",service="registry.example"'
			});
			res.end();
			return;
		}
		const all = served.get(path);
		if (!all) {
			res.writeHead(404).end();
			return;
		}
		const from = range && !ignoreRange ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
		const body = all.subarray(from);
		res.writeHead(from ? 206 : 200, {
			'content-length': body.length,
			...(from ? { 'content-range': `bytes ${from}-${all.length - 1}/${all.length}` } : {})
		});
		const stop = breakAfter.get(path);
		if (stop === undefined) res.end(body);
		else {
			breakAfter.delete(path);
			// Wait past the write, so the bytes leave before the connection breaks.
			res.write(body.subarray(0, stop), () => setTimeout(() => res.destroy(), 50));
		}
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});
afterAll(() => new Promise((done) => server.close(done)));

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'pull-'));
	requests = [];
	breakAfter = new Map();
	ignoreRange = false;
	const repo = 'registry.example/v2/team/app';
	served = new Map([
		['files.example/m.gguf', MODEL],
		[`${repo}/manifests/sha256:${sha(INDEX)}`, INDEX],
		...[AMD_MANIFEST, ARM_MANIFEST].map((m): [string, Buffer] => [
			`${repo}/manifests/sha256:${sha(m)}`,
			m
		]),
		...[CONFIG, LAYER, ARM_LAYER].map((b): [string, Buffer] => [
			`${repo}/blobs/sha256:${sha(b)}`,
			b
		])
	]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (r = release(), lines: string[] = []) =>
	pull({
		release: r,
		profile,
		platform: AMD,
		dir,
		loader: readFileSync(join(PANTRY_DIR, 'download/load.sh'), 'utf8'),
		fetch: fetchLocal,
		log: (line) => lines.push(line)
	});
const has = (path: string) => existsSync(join(dir, path));

describe('planItems', () => {
	it('takes dark blocks and leaves off ones', () => {
		expect(planItems(release(), profile, AMD).map((i) => [i.name, i.blocks])).toEqual([
			['registry.example/team/app', ['a.x']],
			['m.gguf', ['a.x']]
		]);
	});

	it('fetches an image two blocks share once', () => {
		const items = planItems(loadRelease('2027.01'), loadProfile('local-inference-demo'), AMD);
		expect(items.filter((i) => i.name.endsWith('/llama.cpp')).map((i) => i.blocks)).toEqual([
			['inference.llama-cpp', 'safety.shieldstral']
		]);
	});

	it('refuses a file name that would leave the bundle', () => {
		const r = release({ files: [{ name: '../../x', url: 'https://files.example/x' }] });
		expect(() => planItems(r, profile, AMD)).toThrow('not a plain file name');
	});

	it('refuses two different files with one name in one block', () => {
		const file = (n: string) => ({ name: 'x', url: `https://files.example/${n}` });
		expect(() => planItems(release({ files: [file('1'), file('2')] }), profile, AMD)).toThrow(
			'two files are named x'
		);
	});
});

describe('pull', () => {
	it('fetches the platform asked for and the files, and lists every hash', async () => {
		await run();
		expect(readFileSync(join(dir, 'files/a.x/m.gguf'))).toEqual(MODEL);
		expect(has(`images/blobs/sha256/${sha(LAYER)}`)).toBe(true);
		expect(has(`images/blobs/sha256/${sha(ARM_LAYER)}`)).toBe(false);
		const sums = readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n');
		expect(sums.pop()).toBe(`# ${sums.length} files`);
		for (const line of sums) {
			const [sum, path] = line.split('  ');
			expect([path, sha(readFileSync(join(dir, path)))]).toEqual([path, sum]);
		}
		expect(sums.map((l) => l.split('  ')[1])).toEqual([
			'IMAGES',
			'NOT-INCLUDED',
			'files/a.x/m.gguf',
			...[AMD_MANIFEST, CONFIG, LAYER].map((b) => `images/blobs/sha256/${sha(b)}`).sort(),
			'images/index.json',
			'images/manifest.json',
			'images/oci-layout',
			'load.sh'
		]);
		expect(readFileSync(join(dir, 'IMAGES'), 'utf8')).toBe(
			`registry.example/team/app:bundle-${sha(INDEX).slice(0, 16)}\n`
		);
	});

	it('stops at a file with the wrong hash and keeps none of it', async () => {
		served.set('files.example/m.gguf', Buffer.from(MODEL).fill('x', 0, 1));
		await expect(run()).rejects.toThrow('file m.gguf: wrong hash');
		expect([has('files/a.x/m.gguf'), has('files/a.x/m.gguf.part'), has('SHA256SUMS')]).toEqual([
			false,
			false,
			false
		]);
	});

	it.each([
		['index', INDEX, 'manifests'],
		['manifest', AMD_MANIFEST, 'manifests'],
		['config', CONFIG, 'blobs'],
		['layer', LAYER, 'blobs']
	])('stops at an image whose %s has the wrong hash', async (_, data, kind) => {
		served.set(
			`registry.example/v2/team/app/${kind}/sha256:${sha(data)}`,
			Buffer.from(data).fill('x', 0, 1)
		);
		await expect(run()).rejects.toThrow('wrong hash');
		expect(has('SHA256SUMS')).toBe(false);
		expect(has(`images/blobs/sha256/${sha(data)}`)).toBe(false);
	});

	it('stops at a file larger than the release says, without reading the rest', async () => {
		served.set('files.example/m.gguf', Buffer.concat([MODEL, MODEL]));
		await expect(run()).rejects.toThrow('larger than');
		expect(has('files/a.x/m.gguf.part')).toBe(false);
	});

	it('carries on from the byte where it broke off, and fetches nothing twice', async () => {
		breakAfter.set('files.example/m.gguf', 1000);
		await expect(run()).rejects.toThrow('run it again to carry on');
		expect(readFileSync(join(dir, 'files/a.x/m.gguf.part'))).toHaveLength(1000);
		requests = [];
		await run();
		expect(requests).toEqual(['files.example/m.gguf bytes=1000-']);
		expect(readFileSync(join(dir, 'files/a.x/m.gguf'))).toEqual(MODEL);
	});

	it('starts a file over when the server cannot resume', async () => {
		breakAfter.set('files.example/m.gguf', 1000);
		await expect(run()).rejects.toThrow('run it again');
		ignoreRange = true;
		await run();
		expect(readFileSync(join(dir, 'files/a.x/m.gguf'))).toEqual(MODEL);
	});

	it('deletes a damaged start of a file, so the run after that succeeds', async () => {
		mkdirSync(join(dir, 'files/a.x'), { recursive: true });
		writeFileSync(join(dir, 'files/a.x/m.gguf.part'), 'damaged');
		await expect(run()).rejects.toThrow('wrong hash');
		await run();
		expect(has('SHA256SUMS')).toBe(true);
	});

	it('asks for nothing when everything is there, and replaces a file that changed since', async () => {
		await run();
		requests = [];
		await run();
		expect(requests).toEqual([]);
		writeFileSync(join(dir, 'files/a.x/m.gguf'), 'changed');
		await run();
		expect(requests).toEqual(['files.example/m.gguf']);
		expect(readFileSync(join(dir, 'files/a.x/m.gguf'))).toEqual(MODEL);
	});

	it('leaves no list of hashes when it cannot write a whole one', async () => {
		mkdirSync(join(dir, 'SHA256SUMS.part'));
		await expect(run()).rejects.toThrow();
		expect(has('SHA256SUMS')).toBe(false);
	});

	it('names the item when a host does not answer', async () => {
		const r = release({ images: [] });
		const down: Fetch = () =>
			Promise.reject(new TypeError('fetch failed', { cause: new Error('refused') }));
		await expect(
			pull({ release: r, profile, platform: AMD, dir, loader: '', fetch: down })
		).rejects.toThrow('file m.gguf: no answer');
	});

	it('never asks for a file with no hash, and says it is left out', async () => {
		const r = release({
			files: [{ name: 'm.gguf', url: 'https://files.example/m.gguf' }],
			unknown: ['the tuner weights']
		});
		const missing = await run(r);
		expect(requests.filter((q) => q.startsWith('files.example'))).toEqual([]);
		expect(missing).toEqual([
			"the base stack's own images: Alpha, Postgres and deunhealth, which restarts unhealthy services",
			'a.x: file m.gguf, which the release gives no hash for',
			'a.x: the tuner weights'
		]);
		expect(readFileSync(join(dir, 'NOT-INCLUDED'), 'utf8')).toBe(`${missing.join('\n')}\n`);
	});

	it('names a block the profile needs and the release lacks', () => {
		const wants: Profile = { ...profile, flags: { 'b.gone': 'on' } };
		expect(leftOut(release(), wants, [])).toContain(
			'b.gone: everything, because the release lacks this block'
		);
	});

	it('says when an image has no build for the platform', async () => {
		const only = json({ manifests: [{ ...describeBlob(ARM_MANIFEST, OCI_MANIFEST) }] });
		served.set(`registry.example/v2/team/app/manifests/sha256:${sha(only)}`, only);
		const image = {
			image: 'registry.example/team/app',
			version: '1',
			digest: `sha256:${sha(only)}`,
			bytes: {}
		};
		await expect(run(release({ images: [image] }))).rejects.toThrow('no build for linux/amd64');
	});
});

describe('load.sh', () => {
	/** A docker that writes down how it was called and what it was given. */
	const load = () => {
		const bin = join(dir, 'bin');
		mkdirSync(bin);
		writeFileSync(
			join(bin, 'docker'),
			`#!/bin/sh\necho "$@" > ${dir}/called\ntar -t > ${dir}/given\n`
		);
		chmodSync(join(bin, 'docker'), 0o755);
		const { status, stdout, stderr } = spawnSync('bash', [join(dir, 'load.sh')], {
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
			encoding: 'utf8'
		});
		return { status, stdout, stderr };
	};

	it('gives Docker only what the hashes cover', async () => {
		await run();
		writeFileSync(join(dir, 'images/blobs/sha256/stray'), 'left by an earlier pull');
		const { status, stdout } = load();
		expect(status).toBe(0);
		expect(stdout).toContain('files/a.x/m.gguf');
		expect(readFileSync(join(dir, 'called'), 'utf8')).toBe('load\n');
		const given = readFileSync(join(dir, 'given'), 'utf8').trim().split('\n');
		expect(given.sort()).toEqual([
			...[AMD_MANIFEST, CONFIG, LAYER].map((b) => `blobs/sha256/${sha(b)}`).sort(),
			'index.json',
			'manifest.json',
			'oci-layout'
		]);
	});

	it.each([
		['a model file', 'files/a.x/m.gguf'],
		['an image layer', `images/blobs/sha256/${sha(LAYER)}`]
	])('does not touch Docker when %s is damaged', async (_, path) => {
		await run();
		writeFileSync(join(dir, path), 'damaged');
		const { status, stderr } = load();
		expect([status, has('called')]).toEqual([1, false]);
		expect(stderr).toContain('nothing was loaded');
	});

	it.each([
		['inside a line', (list: string) => list.slice(0, list.indexOf('\n') + 30)],
		['at a line break', (list: string) => list.slice(0, list.indexOf('\n') + 1)],
		['just before its last line', (list: string) => list.slice(0, list.lastIndexOf('#'))],
		['inside its last line', (list: string) => list.slice(0, -4)],
		['to nothing', () => '']
	])('does not touch Docker when the list of hashes is cut %s', async (_, cut) => {
		await run();
		const list = join(dir, 'SHA256SUMS');
		writeFileSync(list, cut(readFileSync(list, 'utf8')));
		const { status, stderr } = load();
		expect([status, has('called')]).toEqual([1, false]);
		expect(stderr).toContain('damaged or incomplete');
	});

	it('does not touch Docker when a line is missing from the middle of the list', async () => {
		await run();
		const list = join(dir, 'SHA256SUMS');
		const lines = readFileSync(list, 'utf8').split('\n');
		writeFileSync(list, lines.filter((l) => !l.endsWith('m.gguf')).join('\n'));
		expect([load().status, has('called')]).toEqual([1, false]);
	});

	it('does not touch Docker when the pull did not finish', async () => {
		await run();
		rmSync(join(dir, 'SHA256SUMS'));
		expect([load().status, has('called')]).toEqual([1, false]);
	});
});

describe('the command', () => {
	const cli = async (...argv: string[]) => {
		const lines: string[] = [];
		const code = await main(argv, {
			cwd: dir,
			print: (l) => lines.push(l),
			fetch: () => {
				throw new Error('asked the network for something');
			}
		});
		return { code, out: lines.join('\n') };
	};

	it('dry run lists every item with its size and licence, and downloads nothing', async () => {
		const { code, out } = await cli('local-inference-demo', '--dry-run', '--platform', AMD);
		expect(code).toBe(0);
		const items = planItems(loadRelease('2027.01'), loadProfile('local-inference-demo'), AMD);
		for (const i of items)
			expect(
				out
					.split('\n')
					.some((l) => [i.name, formatBytes(i.bytes), i.license.id].every((x) => l.includes(x)))
			).toBe(true);
	});

	it('refuses a release with gaps unless told otherwise, before asking for anything', async () => {
		const { code, out } = await cli('local-inference-demo', '--platform', AMD, 'bundle');
		expect(code).toBe(1);
		expect(out).toContain('still a draft');
		expect(out).toContain('--allow-draft');
		expect(has('bundle')).toBe(false);
	});

	it('takes paths to files of your own, and refuses a release the profile does not pin', async () => {
		writeFileSync(
			join(dir, 'mine.yaml'),
			'pantry: "2027.02"\nbase: alpha\nflags: { agents.sandbox: on }\n'
		);
		const { code, out } = await cli('mine.yaml', '--release', '2027.01', '--allow-draft', 'bundle');
		expect(code).toBe(1);
		expect(out).toContain('mine pins release 2027.02, not 2027.01');
	});

	it('does not count a missing total against a profile of your own', async () => {
		writeFileSync(
			join(dir, 'mine.yaml'),
			'pantry: "2027.01"\nbase: alpha\nflags: { agents.sandbox: on }\n'
		);
		const { code, out } = await cli('mine.yaml', '--dry-run');
		expect(code).toBe(0);
		expect(out).not.toContain('no download size');
	});

	it('explains itself when asked wrongly', async () => {
		for (const argv of [[], ['x'], ['x', 'y', 'z'], ['x', 'y', '--platform', 'mips'], ['--what']])
			expect((await cli(...argv)).code).toBe(2);
	});
});
