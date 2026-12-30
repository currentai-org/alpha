import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeCommands, planChange, replaceFile, runChange } from './change';
import { loadBlocks, loadProfile } from './load';
import type { Block } from './schema';

const block = (id: string, flags: string[], compose?: string): Block => ({
	id,
	slot: id.split('.')[0],
	title: id,
	summary: id,
	status: 'seed',
	upstream: { project: id, url: 'https://example.org', license: 'MIT', license_checked: null },
	alpha: { flags, env: { required: [], optional: [] }, selfhost_profile: compose },
	requires: [],
	ttl_days: 30
});
const BLOCKS = [block('a.x', ['fx'], 'px'), block('a.y', ['fy'], 'py'), block('a.z', ['fz'])];
const SERVICES = { web: [], sx: ['px'], sy: ['py'], both: ['py', 'mine'], other: ['mine'] };

const plan = (file: string, alphaFlags: string, composeProfiles: string[] = []) => {
	const { changes, kept, next, stop } = planChange(
		Buffer.from(file),
		{ alphaFlags, composeProfiles },
		BLOCKS,
		SERVICES
	);
	return { changes, kept, stop, next: next.toString() };
};

describe('planChange', () => {
	it('lists each flag and Compose profile that changes, with what it takes', () => {
		const { changes } = plan('ALPHA_FLAGS=+fx,-fy\nCOMPOSE_PROFILES=px\n', '-fx,-fy,+fz', ['py']);
		expect(changes).toEqual([
			{
				path: 'ALPHA_FLAGS.fx',
				from: 'on',
				to: 'off',
				needs: 'restart-alpha',
				blocks: ['a.x'],
				services: []
			},
			{
				path: 'ALPHA_FLAGS.fz',
				from: null,
				to: 'on',
				needs: 'restart-alpha',
				blocks: ['a.z'],
				services: []
			},
			{
				path: 'COMPOSE_PROFILES.px',
				from: 'on',
				to: null,
				needs: 'stop-service',
				blocks: ['a.x'],
				services: ['sx']
			},
			{
				path: 'COMPOSE_PROFILES.py',
				from: null,
				to: 'on',
				needs: 'start-service',
				blocks: ['a.y'],
				services: ['sy', 'both']
			}
		]);
	});

	it('reads the lines as Alpha and Compose do, so another way of writing them is no change', () => {
		const file = 'ALPHA_FLAGS="-fx, -fy ,fx"\nCOMPOSE_PROFILES=py , px\n';
		expect(plan(file, '+fx,-fy', ['px', 'py'])).toMatchObject({ changes: [], next: file });
		expect(plan('A=1', '', [])).toMatchObject({ changes: [], next: 'A=1' });
	});

	it("keeps the operator's entries, counts them, and makes a flag a block names follow the profile", () => {
		const p = plan('ALPHA_FLAGS=-mine,-fx,+fy,theirs\nCOMPOSE_PROFILES=mine,px\n', '+fx', ['py']);
		expect(p.next).toBe('ALPHA_FLAGS=-mine,theirs,+fx\nCOMPOSE_PROFILES=mine,py\n');
		expect(p.kept).toEqual({ ALPHA_FLAGS: 2, COMPOSE_PROFILES: 1 });
		expect(p.changes.find((c) => c.path === 'ALPHA_FLAGS.fy')).toMatchObject({
			from: 'on',
			to: null
		});
	});

	it('does not stop a service that a kept profile still runs', () => {
		const p = plan('COMPOSE_PROFILES=mine,py\n', '');
		expect(p.stop).toEqual(['sy']);
		expect(p.changes[0]).toMatchObject({ needs: 'stop-service', services: ['sy'] });
	});

	it.each([
		[
			'comments, quotes and CRLF',
			'# a\r\n  export ALPHA_FLAGS="-fx" # why "so"\r\nB=2\r\n',
			'# a\r\n  export ALPHA_FLAGS="+fx" # why "so"\r\nB=2\r\n'
		],
		[
			'bytes that are not UTF-8 text',
			'A=caf\u00e9 \u00a0\nALPHA_FLAGS=-fx',
			'A=caf\u00e9 \u00a0\nALPHA_FLAGS=+fx'
		],
		[
			'a value over several lines',
			'K="a\nb\\"\n"\nALPHA_FLAGS=\nZ=\'q\'',
			'K="a\nb\\"\n"\nALPHA_FLAGS=+fx\nZ=\'q\''
		],
		['a commented-out line', '# ALPHA_FLAGS=-fy\n', '# ALPHA_FLAGS=-fy\nALPHA_FLAGS=+fx\n'],
		['a missing last newline', 'A=1\r\nB=2', 'A=1\r\nB=2\r\nALPHA_FLAGS=+fx\r\n'],
		['an empty file', '', 'ALPHA_FLAGS=+fx\n']
	])('changes nothing else in a file with %s', (_, before, after) => {
		const { next } = planChange(
			Buffer.from(before, 'latin1'),
			{ alphaFlags: '+fx', composeProfiles: [] },
			BLOCKS,
			SERVICES
		);
		expect(next.toString('latin1')).toBe(after);
	});

	it('quotes an emptied value before a comment, which Compose would read as the value', () => {
		expect(plan('COMPOSE_PROFILES=px # note\n', '').next).toBe('COMPOSE_PROFILES="" # note\n');
	});

	it.each([
		[
			'a name set twice',
			'ALPHA_FLAGS=+s3cret\nA=1\nexport ALPHA_FLAGS=\n',
			'line 3: ALPHA_FLAGS is already set on line 1'
		],
		[
			'a second name set twice',
			'COMPOSE_PROFILES=\nCOMPOSE_PROFILES=s3cret',
			'line 2: COMPOSE_PROFILES'
		],
		['a variable in the value', 'A=1\nALPHA_FLAGS=${s3cret}\n', 'line 2: ALPHA_FLAGS'],
		['a # that may be a comment', 'ALPHA_FLAGS=+s3cret#x\n', 'line 1: ALPHA_FLAGS'],
		['a comment as the value', 'ALPHA_FLAGS= # s3cret\n', 'line 1: ALPHA_FLAGS'],
		['a colon', 'ALPHA_FLAGS: +s3cret\n', 'line 1: ALPHA_FLAGS'],
		['no value at all', 'ALPHA_FLAGS\n', 'line 1: ALPHA_FLAGS'],
		['a byte order mark', '\ufeffALPHA_FLAGS=+s3cret\n', 'line 1: ALPHA_FLAGS'],
		['a list over two lines', 'A=1\nALPHA_FLAGS="+s3cret,\n+b"\n', 'line 2: ALPHA_FLAGS'],
		[
			'the name inside another value',
			'A="s3cret\nALPHA_FLAGS=+b\n"\n',
			'line 2: ALPHA_FLAGS is inside the quoted value that starts on line 1'
		],
		[
			'the name after an escaped quote',
			'A="s3cret\\"\nALPHA_FLAGS=+b\nB="y"\n',
			'line 2: ALPHA_FLAGS is inside'
		],
		['the name between backticks', 'A=`s3cret\nALPHA_FLAGS=+b\n`\n', 'line 2: ALPHA_FLAGS'],
		['a quote that never ends', 'A=1\nB="s3cret\n', 'line 2: a quoted value'],
		['a wildcard profile', 'A=1\nCOMPOSE_PROFILES=*\n', 'line 2: COMPOSE_PROFILES']
	])('refuses %s, naming the line and no value', (_, file, message) => {
		let thrown = '';
		try {
			plan(file, '+fx', ['px']);
		} catch (e) {
			thrown = (e as Error).message;
		}
		expect(thrown).toContain(message);
		expect(thrown).not.toContain('s3cret');
	});

	it('refuses a profile that no Compose service has', () => {
		expect(() =>
			planChange(Buffer.from(''), { alphaFlags: '', composeProfiles: ['px'] }, BLOCKS, { web: [] })
		).toThrow('no service in the profile px');
	});
});

describe('the change command', () => {
	let dir: string;
	let file: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'pantry-change-'));
		file = join(dir, '.env');
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const demo = loadProfile('local-inference-demo');
	const required = loadBlocks()
		.filter((b) => (demo.flags[b.id] ?? 'off') !== 'off')
		.flatMap((b) => b.alpha.env.required)
		.map((v) => `${v}=s3cret\n`)
		.join('');
	const ENV = `# mine\n${required}ALPHA_FLAGS=+dictation,-s3cret-flag\nCOMPOSE_PROFILES=local,s3cret-profile\n`;

	const run = (...options: string[]) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = runChange(
			['local-inference-demo', file, ...options],
			(l) => out.push(l),
			(l) => err.push(l)
		);
		return { code, out, err, text: [...out, ...err].join('\n') };
	};

	it('previews by default: names blocks, services and counts, prints no value, writes nothing', () => {
		writeFileSync(file, ENV);
		const { code, out, text } = run();
		expect(code).toBe(0);
		expect(out).toContain('  speech.asr: flag dictation: on -> off (restart Alpha)');
		expect(out).toContain('  search.searxng: Compose profile searxng: added (start searxng)');
		expect(out).toContain('kept: 1 ALPHA_FLAGS entry that no block names');
		expect(out).toContain('kept: 1 COMPOSE_PROFILES entry that no block names');
		expect(out.at(-1)).toBe('nothing written; add --apply to write it');
		expect(text).not.toContain('s3cret');
		expect(text).not.toContain('merge the two by hand');
		expect(readFileSync(file, 'utf8')).toBe(ENV);
		expect(readdirSync(dir)).toEqual(['.env']);
	});

	it('--apply writes the two lines, keeps the mode, leaves a backup, and does nothing the second time', () => {
		writeFileSync(file, ENV);
		chmodSync(file, 0o640);
		const { code, out, text } = run('--apply');
		expect(code).toBe(0);
		expect(readFileSync(file, 'utf8')).toBe(
			`# mine\n${required}ALPHA_FLAGS=-s3cret-flag,-dictation,+local-inference,+one-chat-sandbox,-read-aloud\n` +
				'COMPOSE_PROFILES=s3cret-profile,kiwix,local,safety,sandbox,searxng\n'
		);
		const backup = readdirSync(dir).filter((f) => f !== '.env');
		expect(backup).toEqual([expect.stringMatching(/^\.env\.before-/)]);
		expect(readFileSync(join(dir, backup[0]), 'utf8')).toBe(ENV);
		expect([file, join(dir, backup[0])].map((f) => statSync(f).mode & 0o777)).toEqual([
			0o640, 0o640
		]);
		expect(out.at(-1)).toBe('  docker compose up -d');
		expect(text).not.toContain('s3cret');

		const written = readFileSync(file);
		expect(run('--apply').out).toContain('no changes');
		expect(readFileSync(file)).toEqual(written);
		expect(readdirSync(dir)).toHaveLength(2);
	});

	it('prints up, then a stop by name for each service up would leave running', () => {
		expect(composeCommands('../selfhost/.env', ['a', 'b'])).toEqual([
			'cd ../selfhost',
			'docker compose up -d',
			'docker compose stop a b'
		]);
		expect(composeCommands("/my env's/prod.env", [])).toEqual([
			"cd '/my env'\\''s'",
			'docker compose --env-file prod.env up -d'
		]);
	});

	it('--json prints only the changes on stdout, as path, from, to and needs', () => {
		writeFileSync(file, ENV);
		const { out, text } = run('--json');
		expect(out).toHaveLength(1);
		const changes = JSON.parse(out[0]);
		expect(changes[0]).toEqual({
			path: 'ALPHA_FLAGS.dictation',
			from: 'on',
			to: 'off',
			needs: 'restart-alpha'
		});
		expect(changes).toContainEqual({
			path: 'COMPOSE_PROFILES.kiwix',
			from: null,
			to: 'on',
			needs: 'start-service'
		});
		expect(text).not.toContain('s3cret');
		run('--apply');
		expect(run('--json').out).toEqual(['[]']);
	});

	it.each([
		['a profile with errors', 'ALPHA_FLAGS=+s3cret\n', 1],
		['a name set twice', `${ENV}ALPHA_FLAGS=\n`, 2]
	])('--apply writes nothing for %s', (_, env, expected) => {
		writeFileSync(file, env);
		const { code, out, err, text } = run('--apply');
		expect({ code, out }).toEqual({ code: expected, out: [] });
		expect(err.some((l) => l.startsWith('error: '))).toBe(true);
		expect(text).not.toContain('s3cret');
		expect(readFileSync(file, 'utf8')).toBe(env);
		expect(readdirSync(dir)).toEqual(['.env']);
	});

	it('writes through a symlink, leaving the link in place', () => {
		writeFileSync(join(dir, 'real'), ENV);
		symlinkSync('real', file);
		expect(run('--apply').code).toBe(0);
		expect(lstatSync(file).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(dir, 'real'), 'utf8')).toContain('searxng');
	});

	it('leaves the file and no litter when it changed underneath, or the backup name is taken', () => {
		writeFileSync(file, 'theirs');
		expect(() => replaceFile(file, Buffer.from('old'), Buffer.from('new'), '.b')).toThrow(
			'changed while'
		);
		expect(readdirSync(dir)).toEqual(['.env']);
		writeFileSync(`${file}.b`, 'earlier');
		expect(() => replaceFile(file, Buffer.from('theirs'), Buffer.from('new'), '.b')).toThrow(
			'EEXIST'
		);
		expect(readFileSync(file, 'utf8')).toBe('theirs');
		expect(readFileSync(`${file}.b`, 'utf8')).toBe('earlier');
		expect(readdirSync(dir)).toHaveLength(2);
	});

	it('refuses bad arguments and a missing file', () => {
		expect(run('--aply')).toMatchObject({ code: 2, out: [] });
		expect(run()).toMatchObject({ code: 2, out: [] });
		expect(
			runChange(
				['one'],
				() => {},
				() => {}
			)
		).toBe(2);
	});
});
