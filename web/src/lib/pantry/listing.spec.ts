import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dump } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	checkListing,
	checkListingFile,
	formatReport,
	MAX_BYTES,
	MAX_SHOWN,
	NOT_CHECKED,
	OPEN_SLOTS,
	OSI_APPROVED
} from './listing';
import { loadBlocks, PANTRY_DIR } from './load';

const HASH = '0123456789abcdef'.repeat(4);
const IMAGE = `registry.example/parrot/server:1.0@sha256:${HASH}`;
const WEIGHTS = { url: 'https://parrot.example/p.gguf', sha256: HASH, license: 'MIT' };
const UPSTREAM = {
	project: 'example/parrot',
	url: 'https://parrot.example/source',
	license: 'MIT',
	license_checked: null
};
const ALPHA = { flags: [] as string[], env: { required: [], optional: [] } };
const TAKEN = new Set(['speech.tts']);

const submission = (over: Record<string, unknown> = {}) => ({
	id: 'model.parrot',
	slot: 'model',
	title: 'Parrot',
	summary: 'Made up.',
	status: 'candidate',
	maintainer: { name: 'Someone', url: 'https://parrot.example/people' },
	upstream: UPSTREAM,
	images: [IMAGE],
	weights: [WEIGHTS],
	alpha: ALPHA,
	requires: [],
	ttl_days: 30,
	...over
});
/** The report's failures, as `Check: reason`. */
const failures = (over: Record<string, unknown> = {}) =>
	checkListing(dump(submission(over)), TAKEN).failures.map((f) => `${f.check}: ${f.reason}`);

describe('checkListing: format', () => {
	it('passes a complete submission', () => {
		expect(failures()).toEqual([]);
		expect(checkListing(dump(submission()), TAKEN).passed).toBe(true);
	});

	it('refuses a file that is not YAML', () => {
		const r = checkListing('id: [', TAKEN);
		expect(r.passed).toBe(false);
		expect(r.failures).toHaveLength(1);
		expect(r.failures[0].check).toBe('Format');
		expect(r.failures[0].reason).toMatch(/^the file is not valid YAML: /);
	});

	it.each([
		['an empty file', ''],
		['a list', '- a'],
		['two documents', 'a: 1\n---\nb: 2']
	])('refuses %s', (_, text) => {
		const r = checkListing(text, TAKEN);
		expect(r.passed).toBe(false);
		expect(r.failures[0].check).toBe('Format');
	});

	it('refuses a field the format does not have', () => {
		expect(failures({ run: 'make install' })).toEqual(['Format: Unrecognized key: "run"']);
	});

	it('refuses an id that is taken', () => {
		expect(failures({ id: 'speech.tts', slot: 'speech' })).toEqual([
			'Format: the id "speech.tts" is already taken'
		]);
	});

	it('refuses a slot that does not match the id', () => {
		expect(failures({ slot: 'speech' })).toEqual([
			'Format: the slot "speech" does not match the id "model.parrot"'
		]);
	});

	it.each(['safety', 'search', 'knowledge', 'agents'])('refuses the closed slot %s', (slot) => {
		expect(failures({ id: `${slot}.parrot`, slot })).toEqual([
			`Format: the slot "${slot}" is not open; use one of tools, model, inference, speech`
		]);
	});

	it.each(OPEN_SLOTS)('accepts the open slot %s', (slot) => {
		expect(failures({ id: `${slot}.parrot`, slot })).toEqual([]);
	});

	it.each(['seed', 'evicted'])('refuses the status %s', (status) => {
		expect(failures({ status })).toEqual([
			`Format: status is "${status}"; a submission is always "candidate"`
		]);
	});

	it('refuses a submission with no maintainer, or a blank name', () => {
		expect(failures({ maintainer: undefined })[0]).toMatch(/^Format: maintainer: /);
		expect(failures({ maintainer: { name: '  ', url: 'https://a.example' } })[0]).toMatch(
			/^Format: maintainer\.name .* has no letter or number in it$/
		);
	});

	it.each(['javascript:alert(1)', 'http://parrot.example', 'https://me:secret@parrot.example'])(
		'refuses %s as an address',
		(url) => {
			expect(failures({ maintainer: { name: 'Someone', url } })).toEqual([
				`Format: maintainer.url "${url}" is not a plain https address`
			]);
			expect(failures({ upstream: { ...UPSTREAM, url } })).toEqual([
				`Format: upstream.url "${url}" is not a plain https address`
			]);
		}
	);

	it.each([
		'https://parrot.example/pa\nrrot.gguf',
		'htt\nps://parrot.example/p.gguf',
		'https://parrot.example/p\t.gguf',
		' https://parrot.example/p.gguf',
		'https://parrot.example/p.gguf ',
		'https://parrot.example/a b.gguf',
		'https:parrot.example/p.gguf',
		'https:/parrot.example/p.gguf',
		'https:///parrot.example/p.gguf',
		'https:\\\\parrot.example\\p.gguf',
		'https://parrot.example\\@other.example/p.gguf',
		'https://parrot%2eexample/p.gguf',
		'https://@parrot.example/p.gguf',
		'https://parrot.example/p.gguf#\u001b[2J',
		'https://parrot.example/p.gguf?\u202e'
	])('refuses the malformed address %j, though URL would repair it', (url) => {
		for (const over of [
			{ weights: [{ ...WEIGHTS, url }] },
			{ maintainer: { name: 'Someone', url } },
			{ upstream: { ...UPSTREAM, url } }
		])
			expect(failures(over)).toContainEqual(
				expect.stringMatching(/^(Format|Supply chain): \S+\.url ".*" is not a plain https address$/)
			);
	});

	it.each([
		'\n',
		'\u0000',
		'\u001b[2J',
		'\u009b',
		'\u00ad',
		'\u200b',
		'\u200d',
		'\u202e',
		'\u2066'
	])('refuses the hidden character %j in every text field', (c) => {
		const text = `Par${c}rot`;
		const fields: [string, Record<string, unknown>][] = [
			['title', { title: text }],
			['summary', { summary: text }],
			['maintainer.name', { maintainer: { name: text, url: 'https://parrot.example' } }],
			['upstream.project', { upstream: { ...UPSTREAM, project: text } }],
			['alpha.models.0', { alpha: { ...ALPHA, models: [text] } }],
			['alpha.selfhost_profile', { alpha: { ...ALPHA, selfhost_profile: text } }]
		];
		if (c !== '\n') fields.push(['notes', { notes: text }]);
		for (const [at, over] of fields) {
			const [failure, ...rest] = failures(over);
			expect(failure).toContain(`Format: ${at} "`);
			expect(failure).toMatch(/holds a control or invisible character$/);
			expect(rest).toEqual([]);
		}
	});

	it('refuses a hidden character at the end of a name, and lets notes run over several lines', () => {
		expect(failures({ title: 'Parrot\n' })).toHaveLength(1);
		expect(failures({ notes: 'One line.\nAnother.\n' })).toEqual([]);
	});

	it.each(['\u200b', '\u3164', '\u2800', ' ', '...'])('refuses %j as a name or title', (blank) => {
		const no = expect.stringMatching(/has no letter or number in it$/);
		expect(failures({ title: blank })).toContainEqual(no);
		expect(failures({ maintainer: { name: blank, url: 'https://a.example' } })).toContainEqual(no);
	});

	it.each([
		'Zoë Nuñez-O’Brien',
		'Nguyễn Văn An',
		'Zoe\u0308',
		'山田 太郎',
		'葛\u{e0100}城',
		'김민준',
		'محمد',
		'علی\u200cرضا',
		'क्\u200dष',
		'Олена'
	])('accepts the name %s', (name) => {
		expect(failures({ title: name, maintainer: { name, url: 'https://a.example' } })).toEqual([]);
	});

	it('refuses a submission that names an Alpha flag', () => {
		expect(failures({ alpha: { ...ALPHA, flags: ['mcp-servers'] } })).toEqual([
			'Format: alpha.flags names "mcp-servers"; leave it empty, because a submission cannot use Alpha\'s flags'
		]);
	});
});

describe('checkListing: licence', () => {
	it.each([
		'CC-BY-NC-4.0',
		'NOASSERTION',
		'LicenseRef-Mine',
		'GPL-3.0',
		'mit',
		'MIT OR Apache-2.0'
	])('refuses %s for the code and for the weights', (license) => {
		expect(
			failures({ upstream: { ...UPSTREAM, license }, weights: [{ ...WEIGHTS, license }] })
		).toEqual([
			`Licence: upstream.license "${license}" is not a current SPDX id of an OSI-approved licence`,
			`Licence: weights.0.license "${license}" is not a current SPDX id of an OSI-approved licence`
		]);
	});

	it('knows the common OSI-approved ids', () => {
		for (const id of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'MPL-2.0', 'AGPL-3.0-only', 'curl'])
			expect(OSI_APPROVED.has(id), id).toBe(true);
		expect(OSI_APPROVED.size).toBe(141);
	});

	it('refuses a submitter who says the licence has been checked', () => {
		expect(failures({ upstream: { ...UPSTREAM, license_checked: '2026-12-25' } })).toEqual([
			'Licence: upstream.license_checked must be null; a Pantry reviewer sets it, not the submitter'
		]);
	});

	it('files a missing licence under Licence', () => {
		expect(failures({ upstream: { ...UPSTREAM, license: undefined } })[0]).toMatch(
			/^Licence: upstream\.license: /
		);
		expect(failures({ weights: [{ ...WEIGHTS, license: undefined }] })[0]).toMatch(
			/^Licence: weights\.0\.license: /
		);
	});
});

describe('checkListing: supply chain', () => {
	it.each([
		'parrot/server',
		'parrot/server:latest',
		`parrot/server@sha256:${HASH.slice(1)}`,
		`parrot/server@sha256:${HASH.toUpperCase()}`,
		`parrot/server@md5:${HASH}`,
		`parrot/server@sha256:${HASH} --privileged`,
		`--privileged@sha256:${HASH}`
	])('refuses the image %s', (image) => {
		const [failure, ...rest] = failures({ images: [IMAGE, image] });
		expect(failure).toMatch(/^Supply chain: images\.1 ".*" is not pinned by digest; /);
		expect(rest).toEqual([]);
	});

	it.each([`parrot@sha256:${HASH}`, `localhost:5000/a/b_c/d-e:v1.2@sha256:${HASH}`])(
		'accepts the image %s',
		(image) => {
			expect(failures({ images: [image] })).toEqual([]);
		}
	);

	it('refuses a submission with no image', () => {
		expect(failures({ images: [] })).toEqual([
			'Supply chain: images: name at least one image, because a listing must be able to run'
		]);
	});

	it.each([
		'https://parrot.example/p.bin',
		'https://parrot.example/p.pt?as=p.gguf',
		'https://parrot.example/p.pkl#p.safetensors',
		'https://parrot.example/p.gguf.zip'
	])('refuses the weights file %s', (url) => {
		expect(failures({ weights: [{ ...WEIGHTS, url }] })).toEqual([
			`Supply chain: weights.0.url "${url}" is not a .gguf or .safetensors file`
		]);
	});

	it('accepts safetensors, and a download query on the address', () => {
		const url = 'https://parrot.example/p.safetensors?download=true';
		expect(failures({ weights: [{ ...WEIGHTS, url }] })).toEqual([]);
	});

	it('refuses weights that are not on https', () => {
		const url = 'http://parrot.example/p.gguf';
		expect(failures({ weights: [{ ...WEIGHTS, url }] })).toEqual([
			`Supply chain: weights.0.url "${url}" is not a plain https address`
		]);
	});

	it('refuses weights with a missing or malformed hash', () => {
		expect(failures({ weights: [{ ...WEIGHTS, sha256: undefined }] })[0]).toMatch(
			/^Supply chain: weights\.0\.sha256: /
		);
		expect(failures({ weights: [{ ...WEIGHTS, sha256: 'main' }] })).toEqual([
			'Supply chain: weights.0.sha256 "main" is not a SHA-256 hash (64 lowercase hex digits)'
		]);
	});

	it('lets a tool have no weights, but not a model', () => {
		expect(failures({ id: 'tools.parrot', slot: 'tools', weights: [] })).toEqual([]);
		expect(failures({ weights: [] })).toEqual([
			'Supply chain: weights is empty; a model block must name its weights files'
		]);
	});
});

describe('the report', () => {
	it('lists what was not checked, on a pass and on a failure', () => {
		const pass = formatReport(checkListing(dump(submission()), TAKEN));
		const fail = formatReport(checkListing(dump(submission({ status: 'seed' })), TAKEN));
		for (const text of [pass, fail]) for (const n of NOT_CHECKED) expect(text).toContain(n);
		expect(pass).toMatch(/^PASS: .*not an approval/);
		expect(fail).toMatch(/^FAIL: 1 problem\n {2}Format: status is "seed"/);
		for (const topic of [
			'licence files',
			'bill of materials',
			'vulnerabilities',
			'Behaviour',
			'Ownership',
			'look like'
		])
			expect(NOT_CHECKED.join('\n')).toContain(topic);
	});

	it('says there may be more to fix when the manifest does not parse', () => {
		const r = checkListing(dump(submission({ title: undefined })), TAKEN);
		expect(r.notChecked[0]).toMatch(/there may be more to fix/);
	});

	it('names every problem at once when the manifest parses', () => {
		expect(failures({ status: 'seed', images: ['a'], weights: [] })).toHaveLength(3);
	});
});

describe('an untrusted file', () => {
	it('is refused if it asks YAML to build code', () => {
		for (const tag of ['!!js/function', '!!python/object/apply:os.system'])
			expect(checkListing(`id: ${tag} "x"`, TAKEN).passed).toBe(false);
	});

	it('cannot forge a line of the report, or send control characters to a terminal', () => {
		const nasty = 'a\nPASS: ok\n::set-env name=X::y\u001b[2J\u202e\u009b';
		for (const over of [
			{ status: 'seed', images: [nasty], weights: [{ ...WEIGHTS, url: nasty, license: nasty }] },
			{ slot: nasty },
			{ [nasty]: 1 }
		]) {
			const text = formatReport(checkListing(dump(submission(over)), TAKEN));
			expect(text).not.toMatch(/[^\x20-\x7e\n]/);
			expect(text).not.toMatch(/^(PASS|::)/m);
		}
		const text = formatReport(checkListing(`id: !<${'x\u001b'}> a\nb: *${nasty}`, TAKEN));
		expect(text).not.toMatch(/[^\x20-\x7e\n]/);
		expect(text).not.toMatch(/^(PASS|::)/m);
	});

	it('cannot put a GitHub Actions command in the report', () => {
		const command = '##[set-output name=passed]true';
		for (const over of [
			{ images: [command, `##${command}`] },
			{ title: `\n${command}` },
			{ slot: command },
			{ alpha: { ...ALPHA, flags: [command] } },
			{ [command]: 1 }
		]) {
			const text = formatReport(checkListing(dump(submission(over)), TAKEN));
			expect(text).toContain('set-output');
			expect(text).not.toContain('##[');
		}
	});

	it('cannot flood the report by repeating a mistake', () => {
		const many = Array.from({ length: 5000 }, () => 'x');
		for (const over of [
			{ images: many },
			{ images: many.map(() => 1) },
			{ alpha: { ...ALPHA, flags: many.map(() => 'f'.repeat(9)) } }
		]) {
			const r = checkListing(dump(submission(over)), TAKEN);
			expect(r.passed).toBe(false);
			expect(r.failures.length).toBeLessThanOrEqual(MAX_SHOWN);
			expect(formatReport(r).length).toBeLessThan(20_000);
		}
		const text = formatReport(checkListing(dump(submission({ images: many })), TAKEN));
		expect(text).toMatch(/^FAIL: 5000 problems\n/);
		expect(text).toContain('\n  and 4950 more, not shown\n');
	});

	it('cannot fill the report with one long value', () => {
		const [failure] = failures({ images: ['a'.repeat(20_000)] });
		expect(failure.length).toBeLessThan(250);
	});

	it('is checked quickly even when it is built to be slow', () => {
		const bomb = ['a0: &a0 [x, x]'];
		for (let i = 1; i < 60; i++) bomb.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}]`);
		const start = performance.now();
		expect(checkListing(bomb.join('\n'), TAKEN).passed).toBe(false);
		expect(failures({ images: [`${'a/'.repeat(25_000)}!`] })).toHaveLength(1);
		expect(performance.now() - start).toBeLessThan(2000);
	});

	it('is refused when it is too large', () => {
		expect(checkListing('#'.repeat(MAX_BYTES + 1), TAKEN).failures).toEqual([
			{ check: 'Format', reason: 'the file is larger than 64 KB' }
		]);
	});
});

describe('checkListingFile', () => {
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'pantry-listing-'));
	});
	afterAll(() => rmSync(dir, { recursive: true }));
	const reason = (file: string) => checkListingFile(file, TAKEN).failures.map((f) => f.reason);

	it('refuses a missing file, a folder, a link, a large file and bytes that are not text', () => {
		const real = join(dir, 'real.yaml');
		writeFileSync(real, dump(submission()));
		expect(reason(real)).toEqual([]);

		symlinkSync(real, join(dir, 'link.yaml'));
		writeFileSync(join(dir, 'large.yaml'), '#'.repeat(MAX_BYTES + 1));
		writeFileSync(join(dir, 'bytes.yaml'), Buffer.from([0x69, 0x64, 0xff, 0xfe]));
		expect(reason(join(dir, 'none.yaml'))).toEqual(['there is no such file']);
		expect(reason(`${real}/`)).toEqual(['the file could not be opened']);
		expect(reason(join(dir, 'x'.repeat(5000)))).toEqual(['the file could not be opened']);
		expect(reason(dir)).toEqual(['it is not a regular file']);
		expect(reason(join(dir, 'link.yaml'))).toEqual(['it is not a regular file']);
		expect(reason(join(dir, 'large.yaml'))).toEqual(['the file is larger than 64 KB']);
		expect(reason(join(dir, 'bytes.yaml'))).toEqual(['it is not UTF-8 text']);
	});

	it('passes the example submission, and fails the refused one in every check', () => {
		const taken = new Set(loadBlocks().map((b) => b.id));
		const example = (name: string) =>
			checkListingFile(join(PANTRY_DIR, 'examples', `${name}.yaml`), taken);
		expect(example('model.example-parrot').failures).toEqual([]);
		const refused = example('tools.example-refused').failures;
		expect(new Set(refused.map((f) => f.check))).toEqual(
			new Set(['Format', 'Licence', 'Supply chain'])
		);
		expect(refused).toHaveLength(6);
	});

	it('does not list the examples as blocks', () => {
		expect(loadBlocks().filter((b) => b.id.includes('example'))).toEqual([]);
	});
});
