import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadBlocks, loadProfile, PANTRY_DIR } from './load';
import type { Block, FlagState, Profile } from './schema';
import { runSettings, selfHostSettings } from './settings';

const block = (id: string, compose?: string, required: string[] = []): Block => ({
	id,
	slot: id.split('.')[0],
	title: id,
	summary: id,
	status: 'seed',
	upstream: { project: id, url: 'https://example.org', license: 'MIT', license_checked: null },
	alpha: {
		flags: [`f-${id.split('.')[1]}`],
		env: { required, optional: [] },
		selfhost_profile: compose
	},
	requires: [],
	ttl_days: 30
});
const profile = (flags: Record<string, FlagState>): Profile => ({
	pantry: '2027.01',
	base: 'potluck-alpha',
	flags
});

describe('selfHostSettings', () => {
	it('starts on, default and dark blocks, serves only on and default, and leaves off and unlisted blocks alone', () => {
		const blocks = ['on', 'default', 'dark', 'off', 'unlisted'].map((s) =>
			block(`a.${s}`, `c-${s}`)
		);
		const s = selfHostSettings(
			profile({ 'a.on': 'on', 'a.default': 'default', 'a.dark': 'dark', 'a.off': 'off' }),
			blocks,
			{}
		);
		expect(s).toEqual({
			alphaFlags: '-f-dark,+f-default,-f-off,+f-on',
			composeProfiles: ['c-dark', 'c-default', 'c-on'],
			errors: [],
			warnings: []
		});
	});

	it('lists a Compose profile once when two blocks share it', () => {
		const s = selfHostSettings(
			profile({ 'a.x': 'on', 'a.y': 'dark' }),
			[block('a.x', 'shared'), block('a.y', 'shared')],
			{}
		);
		expect(s.composeProfiles).toEqual(['shared']);
	});

	it('warns about a dark or served block no Compose profile starts, but not an off one', () => {
		const s = selfHostSettings(
			profile({ 'a.x': 'dark', 'a.y': 'off' }),
			[block('a.x'), block('a.y')],
			{}
		);
		expect(s.warnings).toEqual([
			'a.x: dark, but its manifest names no Compose profile, so these settings do not start it'
		]);
	});

	it('warns before a line replaces a different one in the env file, and not once they match', () => {
		const run = (env: Record<string, string>) =>
			selfHostSettings(profile({ 'a.x': 'on' }), [block('a.x', 'c')], env).warnings;
		expect(run({ ALPHA_FLAGS: '+mine', COMPOSE_PROFILES: 'c,s3' })).toEqual([
			'ALPHA_FLAGS: the env file already sets it to something else; merge the two by hand',
			'COMPOSE_PROFILES: the env file already sets it to something else; merge the two by hand'
		]);
		expect(run({ ALPHA_FLAGS: '+f-x', COMPOSE_PROFILES: 'c' })).toEqual([]);
	});
});

describe('the settings command', () => {
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'pantry-settings-'));
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const run = (name: string, env: string) => {
		const file = join(dir, 'env');
		writeFileSync(file, env);
		const out: string[] = [];
		const err: string[] = [];
		const code = runSettings(
			[name, file],
			(l) => out.push(l),
			(l) => err.push(l)
		);
		return { code, out, err };
	};
	const demo = loadProfile('local-inference-demo');
	const required = loadBlocks()
		.filter((b) => (demo.flags[b.id] ?? 'off') !== 'off')
		.flatMap((b) => b.alpha.env.required);

	it('prints the demo profile as two .env lines, each profile one selfhost/compose.yaml defines', () => {
		const { code, out } = run('local-inference-demo', required.map((v) => `${v}=set`).join('\n'));
		expect(code).toBe(0);
		expect(out).toHaveLength(2);
		expect(out[0]).toBe('ALPHA_FLAGS=-dictation,+local-inference,+one-chat-sandbox,-read-aloud');
		expect(out[1]).toMatch(/^COMPOSE_PROFILES=/);
		const printed = out[1].slice('COMPOSE_PROFILES='.length).split(',');
		expect(printed).toEqual(expect.arrayContaining(['kiwix', 'local', 'safety', 'searxng']));

		const compose = loadYaml(
			readFileSync(join(PANTRY_DIR, '../selfhost/compose.yaml'), 'utf8')
		) as { services: Record<string, { profiles?: string[] }> };
		const defined = new Set(Object.values(compose.services).flatMap((s) => s.profiles ?? []));
		expect(printed.filter((p) => !defined.has(p))).toEqual([]);
	});

	it('names every unset variable, prints no settings, and never prints a value from the env file', () => {
		const { code, out, err } = run(
			'local-inference-demo',
			[
				'KIWIX_URL=http://secret-value-1',
				'COOP_API_KEY="secret-value-2"',
				'ALPHA_FLAGS=+secret-value-3',
				'COMPOSE_PROFILES=secret-value-4',
				'SEARXNG_URL='
			].join('\n')
		);
		expect(code).toBe(1);
		expect(out).toEqual([]);
		const text = err.join('\n');
		for (const v of required.filter((v) => v !== 'KIWIX_URL')) expect(text).toContain(v);
		expect(err.filter((l) => l.startsWith('error: ')).length).toBeGreaterThan(1);
		expect(text).not.toContain('KIWIX_URL');
		expect(text).not.toContain('secret-value');
	});

	it('refuses a missing argument or a profile that does not exist', () => {
		const err: string[] = [];
		expect(
			runSettings(
				['local-inference-demo'],
				() => {},
				(l) => err.push(l)
			)
		).toBe(2);
		expect(err[0]).toMatch(/^usage: /);
		const missing = run('no-such-profile', '');
		expect(missing).toMatchObject({ code: 2, out: [] });
		expect(missing.err[0]).toContain('no-such-profile.yaml');
	});
});
