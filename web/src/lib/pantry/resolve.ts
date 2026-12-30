// Turns a Pantry profile into Alpha's own switches, and says what stops it from running.
//
// The output is an ALPHA_FLAGS value (flags.ts, selfHostFlagValue), so a self-hosted deployment needs
// nothing new to read it. A hosted deployment reads PostHog instead, where the same keys would be set by
// the Stack Control Plane; that bridge is not built yet.

import type { Block, FlagState, Profile } from './schema';

export type Resolution = {
	/** `+key,-key`, sorted, ready for ALPHA_FLAGS. */
	alphaFlags: string;
	/** Problems that mean the profile cannot be deployed as written. */
	errors: string[];
	/** Things that run, but not the way the profile says. */
	warnings: string[];
};

const served = (s: FlagState | undefined) => s === 'on' || s === 'default';

/** Checks each block against Alpha's registered flag keys and env names, and against the other blocks. */
export function checkBlocks(
	blocks: Block[],
	knownFlags: ReadonlySet<string>,
	knownEnv: ReadonlySet<string>
): string[] {
	const errors: string[] = [];
	const ids = new Set<string>();
	for (const b of blocks) {
		if (ids.has(b.id)) errors.push(`${b.id}: listed twice`);
		ids.add(b.id);
		if (b.id.split('.')[0] !== b.slot)
			errors.push(`${b.id}: slot "${b.slot}" does not match the id`);
		for (const f of b.alpha.flags)
			if (!knownFlags.has(f)) errors.push(`${b.id}: Alpha has no flag "${f}" (flagKeys.ts)`);
		for (const v of [
			...b.alpha.env.required,
			...b.alpha.env.optional,
			...(b.alpha.env.bypass ?? [])
		])
			if (!knownEnv.has(v))
				errors.push(`${b.id}: Alpha declares no env var "${v}" (env-manifest.mjs)`);
	}
	for (const b of blocks)
		for (const r of b.requires)
			if (!ids.has(r)) errors.push(`${b.id}: requires unknown block "${r}"`);
	return errors;
}

/**
 * Resolves `profile` against `blocks`. `env` is the deployment's environment, used only to see which
 * required variables are set; values are never read.
 */
export function resolveProfile(
	profile: Profile,
	blocks: Block[],
	env: Readonly<Record<string, string | undefined>>
): Resolution {
	const errors: string[] = [];
	const warnings: string[] = [];
	const byId = new Map(blocks.map((b) => [b.id, b]));
	// Alpha flag -> the blocks that want it on, and the blocks that want it off.
	const want = new Map<string, { on: string[]; off: string[] }>();

	for (const [id, state] of Object.entries(profile.flags)) {
		const block = byId.get(id);
		if (!block) {
			errors.push(`${id}: no such block (a cache miss: add it to pantry/queue/)`);
			continue;
		}
		if (block.status === 'evicted' && state !== 'off')
			errors.push(`${id}: evicted, so it can only be off`);

		const flagless = block.alpha.flags.length === 0;
		if (state === 'dark' && flagless)
			errors.push(
				`${id}: cannot be dark, because Alpha has no flag for it yet; running it means serving it`
			);
		if (state === 'off' && flagless && block.alpha.env.required.length > 0)
			warnings.push(
				`${id}: off has no flag to enforce it; leave ${block.alpha.env.required.join(' and ')} unset`
			);
		if (state === 'off' && flagless && block.alpha.models?.length)
			warnings.push(
				`${id}: off has no flag to enforce it; keep ${block.alpha.models.join(', ')} out of the allowlist`
			);
		// A warning whether or not they are set: which server a value names cannot be told from here.
		const bypass = block.alpha.env.bypass;
		if (!served(state) && bypass?.length)
			warnings.push(
				`${id}: ${state}, but ALPHA_FLAGS alone does not stop Alpha using it; check that it is not reached through ${bypass.join(' or ')}`
			);

		if (state !== 'off') {
			const missing = block.alpha.env.required.filter((v) => !env[v]);
			if (missing.length)
				errors.push(
					`${id}: ${state}, but ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} unset`
				);
		}
		// Dark means ready: switching any one dark block on must not add an error. So a dark block needs
		// its requires served already. Dark is not enough, since only one block is switched at a time.
		if (state !== 'off')
			for (const r of block.requires)
				if (!served(profile.flags[r])) {
					const now = profile.flags[r] ?? 'not listed';
					errors.push(
						state === 'dark'
							? `${id}: dark, but switching it on needs ${r} served, and it is ${now}`
							: `${id}: needs ${r} served, but it is ${now}`
					);
				}

		for (const f of new Set(block.alpha.flags)) {
			const w = want.get(f) ?? { on: [], off: [] };
			(served(state) ? w.on : w.off).push(id);
			want.set(f, w);
		}
	}

	// Alpha flag -> the blocks on it that the profile leaves out. Setting the flag decides them too, and
	// nothing above has checked them.
	const unlisted = new Map<string, string[]>();
	for (const b of byId.values())
		if (!(b.id in profile.flags))
			for (const f of new Set(b.alpha.flags)) unlisted.set(f, [...(unlisted.get(f) ?? []), b.id]);

	const parts: string[] = [];
	for (const [flag, w] of [...want].sort(([a], [b]) => a.localeCompare(b))) {
		if (w.on.length && w.off.length)
			errors.push(
				`flag ${flag}: served by ${w.on.join(', ')} but held back by ${w.off.join(', ')}; one flag cannot do both`
			);
		const left = unlisted.get(flag);
		if (left)
			errors.push(
				`flag ${flag}: set by ${[...w.on, ...w.off].join(', ')}, but also held by ${left.join(', ')}, which this profile does not list; list ${left.join(', ')} so ${left.length === 1 ? 'it is' : 'they are'} checked too`
			);
		// The same promise for a shared flag: switching one holder on would serve the others too.
		const dark = w.off.filter((id) => profile.flags[id] === 'dark');
		if (!w.on.length && dark.length && w.off.length > 1)
			errors.push(
				`flag ${flag}: held back by ${w.off.join(', ')}, so ${dark.join(', ')} ${dark.length === 1 ? 'is' : 'are'} dark but cannot be switched on alone`
			);
		parts.push(`${w.on.length ? '+' : '-'}${flag}`);
	}
	return { alphaFlags: parts.join(','), errors, warnings };
}
