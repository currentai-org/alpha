import { describe, expect, it } from 'vitest';
import { allKeys } from '../../../config/env-manifest.mjs';
import { FLAG_KEY_NAMES } from '../chat/server/flagKeys';
import { loadBlocks, loadProfile, loadRequests } from './load';
import { checkBlocks, resolveProfile } from './resolve';
import type { Block, Profile } from './schema';

const knownFlags = new Set(FLAG_KEY_NAMES);
const knownEnv = new Set<string>(allKeys());

describe('the committed Pantry data', () => {
	const blocks = loadBlocks();

	it('every block manifest parses, and binds only to flags and env vars Alpha declares', () => {
		expect(blocks.length).toBeGreaterThanOrEqual(10);
		expect(checkBlocks(blocks, knownFlags, knownEnv)).toEqual([]);
	});

	it('no request in the queue names a block that already exists', () => {
		const ids = new Set(blocks.map((b) => b.id));
		expect(loadRequests().filter((r) => ids.has(r.id))).toEqual([]);
	});

	it('the local inference demo profile resolves with no errors once its required env is set', () => {
		const profile = loadProfile('local-inference-demo');
		const env = Object.fromEntries(
			blocks.flatMap((b) => b.alpha.env.required).map((v) => [v, 'set'])
		);
		const r = resolveProfile(profile, blocks, env);
		expect(r.errors).toEqual([]);
		expect(r.alphaFlags).toBe('-dictation,+local-inference,+one-chat-sandbox,-read-aloud');
	});

	it.each(['off', 'dark'] as const)(
		'llama.cpp %s names the variables that can keep it as the main model',
		(state) => {
			const r = resolveProfile(profile({ 'inference.llama-cpp': state }), blocks, {});
			expect(r.errors).toEqual([]);
			expect(r.warnings).toEqual([
				expect.stringMatching(
					/^inference\.llama-cpp: .*OPENAI_BASE_URL or OPENAI_API_BASE_URLS or ALPHA_MODELS_FILE$/
				)
			]);
		}
	);
});

const block = (
	id: string,
	over: Partial<Block> = {},
	flags: string[] = [],
	required: string[] = []
): Block => ({
	id,
	slot: id.split('.')[0],
	title: id,
	summary: id,
	status: 'seed',
	upstream: { project: id, url: 'https://example.org', license: 'MIT', license_checked: null },
	alpha: { flags, env: { required, optional: [] } },
	requires: [],
	ttl_days: 30,
	...over
});
const profile = (flags: Profile['flags']): Profile => ({
	pantry: '2027.01',
	base: 'potluck-alpha',
	flags
});

describe('resolveProfile', () => {
	it("serves a block's flags when it is on or default, and holds them back when it is dark or off", () => {
		const blocks = [
			block('a.on', {}, ['f-on']),
			block('a.def', {}, ['f-def']),
			block('a.dark', {}, ['f-dark']),
			block('a.off', {}, ['f-off'])
		];
		const r = resolveProfile(
			profile({ 'a.on': 'on', 'a.def': 'default', 'a.dark': 'dark', 'a.off': 'off' }),
			blocks,
			{}
		);
		expect(r).toEqual({ alphaFlags: '-f-dark,+f-def,-f-off,+f-on', errors: [], warnings: [] });
	});

	it('refuses dark for a block Alpha has no flag for, since running it would serve it', () => {
		const r = resolveProfile(profile({ 'a.x': 'dark' }), [block('a.x')], {});
		expect(r.errors).toEqual([
			'a.x: cannot be dark, because Alpha has no flag for it yet; running it means serving it'
		]);
	});

	it("requires a dark block's env, because dark means deployed", () => {
		const r = resolveProfile(profile({ 'a.x': 'dark' }), [block('a.x', {}, ['f'], ['X_URL'])], {});
		expect(r.errors).toEqual(['a.x: dark, but X_URL is unset']);
	});

	it("does not require an off block's env", () => {
		const r = resolveProfile(profile({ 'a.x': 'off' }), [block('a.x', {}, ['f'], ['X_URL'])], {});
		expect(r.errors).toEqual([]);
	});

	it('warns that off cannot be enforced for a flagless block that runs on env alone', () => {
		const r = resolveProfile(profile({ 'a.x': 'off' }), [block('a.x', {}, [], ['X_URL'])], {
			X_URL: 'set'
		});
		expect(r.warnings).toEqual(['a.x: off has no flag to enforce it; leave X_URL unset']);
	});

	it.each([
		['off', true],
		['dark', true],
		['on', false],
		['default', false]
	] as const)(
		'for a block that is %s, warns that env can serve it past its flag: %s',
		(state, warned) => {
			const b = block('a.x', {}, ['f']);
			b.alpha.env.bypass = ['MAIN_URL', 'OTHER_URL'];
			// The same for any value: whose address it is cannot be told, so it is never an error either.
			for (const env of [{}, { MAIN_URL: 'http://somewhere' }]) {
				const r = resolveProfile(profile({ 'a.x': state }), [b], env);
				expect(r.errors).toEqual([]);
				expect(r.warnings).toEqual(
					warned
						? [
								`a.x: ${state}, but ALPHA_FLAGS alone does not stop Alpha using it; check that it is not reached through MAIN_URL or OTHER_URL`
							]
						: []
				);
			}
		}
	);

	it.each(['off', 'dark'] as const)(
		'gives no such warning for a block that is %s and has a flag and no such variable',
		(state) => {
			const r = resolveProfile(profile({ 'a.x': state }), [block('a.x', {}, ['f'])], {});
			expect(r).toEqual({ alphaFlags: '-f', errors: [], warnings: [] });
		}
	);

	it('refuses a served block whose dependency is not served', () => {
		const blocks = [block('a.x', { requires: ['a.y'] }), block('a.y')];
		expect(resolveProfile(profile({ 'a.x': 'on', 'a.y': 'dark' }), blocks, {}).errors).toContain(
			'a.x: needs a.y served, but it is dark'
		);
	});

	it('refuses two blocks that disagree about one shared Alpha flag', () => {
		const blocks = [block('a.x', {}, ['shared']), block('a.y', {}, ['shared'])];
		expect(resolveProfile(profile({ 'a.x': 'on', 'a.y': 'off' }), blocks, {}).errors).toEqual([
			'flag shared: served by a.x but held back by a.y; one flag cannot do both'
		]);
	});

	it('refuses a dark block whose dependency is off, because switching it on would fail', () => {
		const blocks = [block('a.x', { requires: ['a.y'] }, ['f-x']), block('a.y', {}, ['f-y'])];
		expect(resolveProfile(profile({ 'a.x': 'dark', 'a.y': 'off' }), blocks, {}).errors).toEqual([
			'a.x: dark, but switching it on needs a.y served, and it is off'
		]);
	});

	it('refuses a dark block that shares an Alpha flag with an off block', () => {
		const blocks = [block('a.x', {}, ['shared']), block('a.y', {}, ['shared'])];
		expect(resolveProfile(profile({ 'a.x': 'dark', 'a.y': 'off' }), blocks, {}).errors).toEqual([
			'flag shared: held back by a.x, a.y, so a.x is dark but cannot be switched on alone'
		]);
	});

	it('refuses a dark block whose dependency is only dark and accepts it once the dependency is on', () => {
		const blocks = [block('a.x', { requires: ['a.y'] }, ['f-x']), block('a.y', {}, ['f-y'])];
		expect(resolveProfile(profile({ 'a.x': 'dark', 'a.y': 'dark' }), blocks, {}).errors).toEqual([
			'a.x: dark, but switching it on needs a.y served, and it is dark'
		]);
		expect(resolveProfile(profile({ 'a.x': 'dark', 'a.y': 'on' }), blocks, {}).errors).toEqual([]);
	});

	it('refuses two dark blocks that share an Alpha flag, because neither can be switched on alone', () => {
		const blocks = [block('a.x', {}, ['shared']), block('a.y', {}, ['shared'])];
		expect(resolveProfile(profile({ 'a.x': 'dark', 'a.y': 'dark' }), blocks, {}).errors).toEqual([
			'flag shared: held back by a.x, a.y, so a.x, a.y are dark but cannot be switched on alone'
		]);
	});

	it.each(['on', 'off', 'dark'] as const)(
		'refuses a listed block that is %s when an unlisted block shares its Alpha flag',
		(state) => {
			const blocks = [block('a.x', {}, ['shared']), block('a.y', {}, ['shared'], ['Y_URL'])];
			expect(resolveProfile(profile({ 'a.x': state }), blocks, {}).errors).toEqual([
				'flag shared: set by a.x, but also held by a.y, which this profile does not list; list a.y so it is checked too'
			]);
		}
	);

	it('accepts a shared flag once the unlisted block is listed and agrees', () => {
		const blocks = [block('a.x', {}, ['shared']), block('a.y', {}, ['shared'], ['Y_URL'])];
		const resolve = (flags: Profile['flags'], env = {}) =>
			resolveProfile(profile(flags), blocks, env).errors;
		expect(resolve({ 'a.x': 'off', 'a.y': 'off' })).toEqual([]);
		expect(resolve({ 'a.x': 'on', 'a.y': 'on' })).toEqual(['a.y: on, but Y_URL is unset']);
		expect(resolve({ 'a.x': 'on', 'a.y': 'on' }, { Y_URL: 'set' })).toEqual([]);
	});

	it('refuses an unlisted block only when a listed block holds one of its flags', () => {
		// Every profile of three blocks, each unlisted or in one of the four states, and each holding
		// neither, either or both of two flags. No env, requires or evicted blocks, so the only other
		// errors are about flags.
		const states = [undefined, 'off', 'dark', 'on', 'default'] as const;
		const options = ['a.x', 'a.y', 'a.z'].map((id) =>
			states.flatMap((state) =>
				[[], ['f'], ['g'], ['f', 'g']].map((flags) => ({ id, state, flags }))
			)
		);
		const wrong: string[] = [];
		let refused = 0;
		for (const x of options[0])
			for (const y of options[1])
				for (const z of options[2]) {
					const all = [x, y, z];
					const listed = all.filter((b) => b.state);
					const { errors } = resolveProfile(
						profile(Object.fromEntries(listed.map((b) => [b.id, b.state!]))),
						all.map((b) => block(b.id, {}, b.flags)),
						{}
					);
					for (const f of ['f', 'g']) {
						const holders = all.filter((b) => b.flags.includes(f));
						const expected = holders.some((b) => b.state) && holders.some((b) => !b.state);
						const found = errors.filter((e) => e.startsWith(`flag ${f}: set by`));
						if (expected) refused++;
						if (
							found.length !== (expected ? 1 : 0) ||
							(expected && !holders.every((b) => found[0].includes(b.id)))
						)
							wrong.push(`${JSON.stringify(all)} ${f}: ${errors.join('; ')}`);
					}
				}
		expect(refused).toBeGreaterThan(0);
		expect(wrong.slice(0, 5)).toEqual([]);
	});

	it('still resolves after a dark block is switched on, for three blocks over two flags', () => {
		// Covers every profile of three blocks where each is unlisted, off, dark or on, holds no flag or
		// one of two, and requires any of the other two. Each dark block is switched on by itself. The
		// result is another profile in this set, so switching the rest on in any order is covered too.
		// Not covered: `default`, required env, evicted blocks, a block with two flags, a block that
		// requires itself, or more than three blocks.
		const ids = ['a.x', 'a.y', 'a.z'];
		const options = ids.map((id) => {
			const [p, q] = ids.filter((other) => other !== id);
			return ([undefined, 'off', 'dark', 'on'] as const).flatMap((state) =>
				[[], ['f'], ['g']].flatMap((flags) =>
					[[], [p], [q], [p, q]].map((requires) => ({
						state,
						block: block(id, { requires }, flags)
					}))
				)
			);
		});
		const broken: string[] = [];
		let switched = 0;
		for (const x of options[0])
			for (const y of options[1])
				for (const z of options[2]) {
					const blocks = [x.block, y.block, z.block];
					const flags: Profile['flags'] = {};
					for (const b of [x, y, z]) if (b.state) flags[b.block.id] = b.state;
					if (resolveProfile(profile(flags), blocks, {}).errors.length) continue;
					for (const [id, state] of Object.entries(flags)) {
						if (state !== 'dark') continue;
						switched++;
						const { errors } = resolveProfile(profile({ ...flags, [id]: 'on' }), blocks, {});
						if (errors.length) broken.push(`${JSON.stringify(flags)} ${id}: ${errors.join('; ')}`);
					}
				}
		expect(switched).toBeGreaterThan(0);
		expect(broken.slice(0, 5)).toEqual([]);
	});

	it('reports an unknown block as a cache miss', () => {
		expect(resolveProfile(profile({ 'a.nope': 'on' }), [], {}).errors).toEqual([
			'a.nope: no such block (a cache miss: add it to pantry/queue/)'
		]);
	});

	it('keeps an evicted block off', () => {
		const r = resolveProfile(
			profile({ 'a.x': 'on' }),
			[block('a.x', { status: 'evicted' }, ['f'])],
			{}
		);
		expect(r.errors).toEqual(['a.x: evicted, so it can only be off']);
	});
});

describe('checkBlocks', () => {
	it('rejects a flag or env var Alpha does not declare', () => {
		const errors = checkBlocks(
			[block('a.x', {}, ['no-such-flag'], ['NO_SUCH_VAR'])],
			new Set(),
			new Set()
		);
		expect(errors).toEqual([
			'a.x: Alpha has no flag "no-such-flag" (flagKeys.ts)',
			'a.x: Alpha declares no env var "NO_SUCH_VAR" (env-manifest.mjs)'
		]);
	});

	it('rejects a bypass variable Alpha does not declare', () => {
		const b = block('a.x');
		b.alpha.env.bypass = ['NO_SUCH_VAR'];
		expect(checkBlocks([b], new Set(), new Set())).toEqual([
			'a.x: Alpha declares no env var "NO_SUCH_VAR" (env-manifest.mjs)'
		]);
	});
});
