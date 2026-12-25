// The command line behind `kitchen-sink/download/run.sh pull`.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { load as loadYaml } from 'js-yaml';
import { KITCHEN_SINK_DIR, loadBlocks } from './load';
import { formatBytes, leftOut, planItems, pull, type Fetch } from './pull';
import { checkRelease, downloadBytes, Platform, Release } from './release';
import { Profile } from './schema';

const USAGE = `usage: run.sh pull <profile> [--release <release>] [--platform linux/amd64|linux/arm64]
                   [--dry-run] [--allow-draft] <bundle directory>

  <profile>      a name in kitchen-sink/profiles, or a path to a .yaml file
  --release      a name in kitchen-sink/releases, or a path; the one the profile pins by default
  --platform     the machine the bundle is for; this one by default
  --dry-run      list what would be downloaded, and download nothing
  --allow-draft  use a release checkRelease refuses, and leave out what it gives no hash for`;

class Refusal extends Error {}

function read<T>(
	kind: 'profiles' | 'releases',
	arg: string,
	cwd: string,
	parse: (d: unknown) => T
) {
	const path = /\.ya?ml$/.test(arg)
		? resolve(cwd, arg)
		: join(KITCHEN_SINK_DIR, kind, `${arg}.yaml`);
	if (!existsSync(path)) throw new Refusal(`no such file: ${path}`);
	return {
		name: basename(path).replace(/\.ya?ml$/, ''),
		data: parse(loadYaml(readFileSync(path, 'utf8')))
	};
}

const hostPlatform = () =>
	({ x64: 'linux/amd64', arm64: 'linux/arm64' })[process.arch as string] ?? process.arch;

export interface Surroundings {
	cwd: string;
	print: (line: string) => void;
	fetch?: Fetch;
}

/** Runs `pull` and returns its exit code: 0 done, 1 stopped, 2 asked wrongly. */
export async function main(argv: string[], { cwd, print, fetch }: Surroundings): Promise<number> {
	let args;
	try {
		args = parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				release: { type: 'string' },
				platform: { type: 'string' },
				'dry-run': { type: 'boolean', default: false },
				'allow-draft': { type: 'boolean', default: false }
			}
		});
	} catch (e) {
		print(`${(e as Error).message}\n${USAGE}`);
		return 2;
	}
	const dry = args.values['dry-run'];
	const [profileArg, dir, extra] = args.positionals;
	const platform = Platform.safeParse(args.values.platform ?? hostPlatform());
	if (!profileArg || (!dir && !dry) || extra || !platform.success) {
		print(USAGE);
		return 2;
	}

	try {
		const { name, data: profile } = read('profiles', profileArg, cwd, (d) => Profile.parse(d));
		const { data: release } = read(
			'releases',
			args.values.release ?? profile.kitchen_sink,
			cwd,
			(d) => Release.parse(d)
		);
		// A profile of the caller's own has no total in the release to compare with, and that is fine.
		const total: Record<Platform, number> = {
			'linux/amd64': downloadBytes(release, profile, 'linux/amd64'),
			'linux/arm64': downloadBytes(release, profile, 'linux/arm64')
		};
		const problems = checkRelease(
			{ ...release, download_bytes: { [name]: total, ...release.download_bytes } },
			name,
			profile,
			loadBlocks()
		);
		const items = planItems(release, profile, platform.data);
		const missing = leftOut(release, profile, items);

		print(`${name}, release ${release.release} (${release.status}), ${platform.data}`);
		for (const i of items)
			print(
				[
					i.sha256 ? '  ' : '! ',
					i.kind.padEnd(6),
					formatBytes(i.bytes).padStart(8),
					`  ${i.name}  [${i.license.id}, ${i.license.checked ? `read ${i.license.checked}` : 'not read by a person yet'}]`,
					`  ${i.blocks.join(', ')}`,
					i.sha256 ? '' : '  NO HASH, never downloaded'
				].join('')
			);
		const fetched = items.filter((i) => i.sha256).reduce((sum, i) => sum + (i.bytes ?? 0), 0);
		print(`To download: ${formatBytes(fetched)}`);
		const listed = downloadBytes(release, profile, platform.data);
		if (listed !== fetched) print(`With what has no hash: ${formatBytes(listed)} known so far`);
		print('Not included:');
		for (const m of missing) print(`  ${m}`);

		if (profile.kitchen_sink !== release.release)
			throw new Refusal(`${name} pins release ${profile.kitchen_sink}, not ${release.release}`);
		if (problems.length) {
			print(`This release is not ready to use (${problems.length} problems):`);
			for (const p of problems) print(`  ${p}`);
		}
		if (dry) {
			print('Dry run: nothing was downloaded.');
			return 0;
		}
		if (problems.length && !args.values['allow-draft'])
			throw new Refusal('refused. --allow-draft downloads what has a hash and leaves out the rest');

		const bundle = resolve(cwd, dir);
		await pull({
			release,
			profile,
			platform: platform.data,
			dir: bundle,
			loader: readFileSync(join(KITCHEN_SINK_DIR, 'download/load.sh'), 'utf8'),
			fetch,
			log: print
		});
		print(`${problems.length ? 'PARTIAL BUNDLE' : 'BUNDLE'} in ${bundle}. Every hash matched.`);
		print(`Copy it to the machine that will run it, then: bash ${basename(bundle)}/load.sh`);
		return 0;
	} catch (e) {
		const error = e as Error;
		print(`pull: ${error.message}`);
		if (error.cause instanceof Error) print(`  ${error.cause.message}`);
		return 1;
	}
}
