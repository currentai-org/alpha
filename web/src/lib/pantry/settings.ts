// Turns a Pantry profile into the two .env lines a self-hosted Alpha needs: ALPHA_FLAGS, which the app
// reads, and COMPOSE_PROFILES, which selfhost/compose.yaml reads. From web/:
//
//   npx vite-node --script src/lib/pantry/settings.ts local-inference-demo ../selfhost/.env
//
// The two lines go to stdout, warnings and errors to stderr. Alpha's Vite plugins may also write to stdout
// as vite-node starts, so a script should keep only the lines `grep -E '^(ALPHA_FLAGS|COMPOSE_PROFILES)='`
// matches. A profile with errors prints no settings. Values in the env file are never printed, only names.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { loadBlocks, loadProfile } from './load';
import { resolveProfile, type Resolution } from './resolve';
import type { Block, Profile } from './schema';

export type Settings = Resolution & {
	/** Compose profiles that run the profile's dark and served blocks, sorted. */
	composeProfiles: string[];
};

/** `env` is the deployment's env file. Its values decide errors and warnings but never appear in them. */
export function selfHostSettings(
	profile: Profile,
	blocks: Block[],
	env: Readonly<Record<string, string | undefined>>
): Settings {
	const resolution = resolveProfile(profile, blocks, env);
	const warnings = [...resolution.warnings];
	const compose = new Set<string>();
	for (const b of blocks) {
		const state = profile.flags[b.id] ?? 'off';
		if (state === 'off') continue;
		if (b.alpha.selfhost_profile) compose.add(b.alpha.selfhost_profile);
		else
			warnings.push(
				`${b.id}: ${state}, but its manifest names no Compose profile, so these settings do not start it`
			);
	}
	const composeProfiles = [...compose].sort();

	// Pasting a line over one the operator wrote would drop whatever else theirs held.
	const lines = {
		ALPHA_FLAGS: resolution.alphaFlags,
		COMPOSE_PROFILES: composeProfiles.join(',')
	};
	for (const [name, value] of Object.entries(lines))
		if (env[name] && env[name] !== value)
			warnings.push(
				`${name}: the env file already sets it to something else; merge the two by hand`
			);

	return { ...resolution, warnings, composeProfiles };
}

const USAGE = 'usage: npx vite-node --script src/lib/pantry/settings.ts <profile> <env file>';

/** The command. Returns the exit code: 0 with settings, 1 for a profile that cannot run, 2 for bad input. */
export function runSettings(
	args: string[],
	out: (line: string) => void,
	err: (line: string) => void
): number {
	const [name, envFile] = args;
	if (args.length !== 2 || !name || !envFile) {
		err(USAGE);
		return 2;
	}
	let settings: Settings;
	try {
		const env = parseEnv(readFileSync(envFile, 'utf8'));
		settings = selfHostSettings(loadProfile(name), loadBlocks(), env);
	} catch (e) {
		err(`error: ${e instanceof z.ZodError ? z.prettifyError(e) : (e as Error).message}`);
		return 2;
	}
	for (const w of settings.warnings) err(`warning: ${w}`);
	for (const e of settings.errors) err(`error: ${e}`);
	if (settings.errors.length) return 1;
	out(`ALPHA_FLAGS=${settings.alphaFlags}`);
	out(`COMPOSE_PROFILES=${settings.composeProfiles.join(',')}`);
	return 0;
}

// vite-node's --script puts this file's path in argv[1], so importing the module runs nothing.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exitCode = runSettings(process.argv.slice(2), console.log, console.error);
}
