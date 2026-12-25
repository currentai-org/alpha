import { describe, expect, it } from 'vitest';
import { loadBlocks, loadProfile } from './load';
import { checkRelease, deployedBlocks, downloadBytes, loadRelease, Release } from './release';
import type { Block, Profile } from './schema';

const HASH = 'a'.repeat(64);
const DATE = '2027-01-02';
const mit = { id: 'MIT', checked: DATE };

const manifest = (id: string): Block => ({
	id,
	slot: id.split('.')[0],
	title: id,
	summary: id,
	status: 'seed',
	upstream: { project: id, url: 'https://example.org', license: 'MIT', license_checked: DATE },
	alpha: { flags: [], env: { required: [], optional: [] } },
	requires: [],
	ttl_days: 30
});
const image = () => ({
	image: 'example.org/x',
	version: '1',
	digest: `sha256:${HASH}`,
	bytes: { 'linux/amd64': 100, 'linux/arm64': 90 }
});
const file = () => ({ name: 'm.gguf', url: 'https://example.org/m', sha256: HASH, bytes: 5 });
const good = () => ({
	release: '2027.01',
	status: 'released',
	download_bytes: { demo: { 'linux/amd64': 105, 'linux/arm64': 95 } },
	blocks: { 'a.x': { version: '1', license: mit, images: [image()], files: [file()] } }
});
const demo: Profile = { kitchen_sink: '2027.01', base: 'alpha', flags: { 'a.x': 'on' } };
const check = (data: unknown, profile = demo, blocks = [manifest('a.x'), manifest('a.y')]) =>
	checkRelease(Release.parse(data), 'demo', profile, blocks);
/** The good release with its one block changed. */
const withBlock = (change: object) => {
	const r = good();
	return { ...r, blocks: { 'a.x': { ...r.blocks['a.x'], ...change } } };
};

describe('checkRelease', () => {
	it('accepts a complete release', () => {
		expect(check(good())).toEqual([]);
	});

	it('refuses a draft, however complete', () => {
		expect(check({ ...good(), status: 'draft' })).toEqual(['release: still a draft']);
	});

	it('refuses an image with no digest', () => {
		expect(check(withBlock({ images: [{ ...image(), digest: undefined }] }))).toEqual([
			'a.x: image example.org/x: no digest'
		]);
	});

	it('refuses a file with no hash', () => {
		expect(check(withBlock({ files: [{ ...file(), sha256: undefined }] }))).toEqual([
			'a.x: file m.gguf: no hash'
		]);
	});

	it('refuses a licence nobody has read, on the block, an image or a file', () => {
		const unread = { id: 'MIT' };
		expect(
			check(
				withBlock({
					license: unread,
					images: [{ ...image(), license: unread }],
					files: [{ ...file(), license: unread }]
				})
			)
		).toEqual([
			'a.x: no date for reading the MIT licence',
			'a.x: image example.org/x: no date for reading the MIT licence',
			'a.x: file m.gguf: no date for reading the MIT licence'
		]);
	});

	it.each(['on', 'default', 'dark'] as const)('refuses to lack a block the profile has %s', (s) => {
		expect(check(good(), { ...demo, flags: { 'a.x': 'on', 'a.y': s } })).toEqual([
			'a.y: demo needs it, but the release lacks it'
		]);
	});

	it('does not need a block the profile has off', () => {
		expect(check(good(), { ...demo, flags: { 'a.x': 'on', 'a.y': 'off' } })).toEqual([]);
	});

	it('refuses a missing size, and a total that is not the sum of its parts', () => {
		expect(check(withBlock({ images: [{ ...image(), bytes: { 'linux/amd64': 100 } }] }))).toEqual([
			'a.x: image example.org/x: no size for linux/arm64',
			'release: download size on linux/arm64 is 95, but its parts add up to 5'
		]);
		expect(check(withBlock({ files: [{ ...file(), bytes: undefined }] }))).toContain(
			'a.x: file m.gguf: no size'
		);
		expect(check({ ...good(), download_bytes: {} })).toEqual([
			'release: no download size for demo'
		]);
	});

	it('refuses two blocks that give one download different sizes', () => {
		const r = good();
		const other = {
			version: '1',
			license: mit,
			images: [{ ...image(), bytes: { 'linux/amd64': 101, 'linux/arm64': 90 } }],
			files: [{ ...file(), bytes: 6 }]
		};
		expect(check({ ...r, blocks: { ...r.blocks, 'a.y': other } })).toEqual([
			'a.y: image example.org/x on linux/amd64: size is 101, but a.x gives the same download 100',
			'a.y: file m.gguf: size is 6, but a.x gives the same download 5'
		]);
	});

	it('refuses anything still listed as unknown', () => {
		expect(check(withBlock({ unknown: ['the voices'] }))).toEqual([
			'a.x: not known yet: the voices'
		]);
	});

	it('refuses a licence or a date the block manifest does not have', () => {
		expect(check(withBlock({ license: { id: 'Apache-2.0', checked: '2027-01-03' } }))).toEqual([
			'a.x: licence is Apache-2.0, but its manifest says MIT',
			'a.x: licence read 2027-01-03, but its manifest says 2027-01-02'
		]);
	});

	it('refuses an unknown block, an empty block, and a profile pinned to another release', () => {
		expect(check(good(), demo, [])).toEqual(['a.x: no such block']);
		expect(check(withBlock({ images: [], files: [] }))).toContain(
			'a.x: no image or file to download'
		);
		expect(check(good(), { ...demo, kitchen_sink: '2027.02' })).toEqual([
			'release: this is 2027.01, but demo pins 2027.02'
		]);
	});
});

describe('Release', () => {
	it('rejects a tag where a digest belongs, and a short hash', () => {
		const bad = withBlock({
			images: [{ ...image(), digest: 'latest' }],
			files: [{ ...file(), sha256: 'abc123' }]
		});
		expect(Release.safeParse(bad).success).toBe(false);
	});
});

describe('downloadBytes', () => {
	it('counts an image two blocks share once', () => {
		const r = good();
		const shared = {
			...r,
			blocks: { ...r.blocks, 'a.y': { version: '1', license: mit, images: [image()], files: [] } }
		};
		const both: Profile = { ...demo, flags: { 'a.x': 'on', 'a.y': 'dark' } };
		expect(downloadBytes(Release.parse(shared), both, 'linux/amd64')).toBe(105);
	});
});

describe('the 2027.01 draft', () => {
	const release = loadRelease('2027.01');
	const profile = loadProfile('local-inference-demo');

	it('has every block the demo profile deploys, and no other', () => {
		expect(Object.keys(release.blocks).sort()).toEqual(deployedBlocks(profile).sort());
	});

	it('is refused only for being a draft, for unread licences and for these gaps', () => {
		const errors = checkRelease(release, 'local-inference-demo', profile, loadBlocks());
		expect(errors.filter((e) => !e.includes('no date for reading'))).toEqual([
			'release: still a draft',
			'knowledge.kiwix: file wikipedia_en_top_mini.zim: no hash',
			'knowledge.kiwix: file wikipedia_en_top_mini.zim: no size',
			'knowledge.kiwix: not known yet: the dated name and the licence of wikipedia_en_top_mini.zim',
			'speech.tts: not known yet: the address, hash, size and licence of inno_tuner/model.safetensors, which the server also fetches on its first start',
			'speech.asr: file config.json: no hash',
			'speech.asr: file tokenizer.json: no hash',
			'speech.asr: file vocabulary.txt: no hash'
		]);
	});
});
