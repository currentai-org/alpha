// Shows what a Pantry profile would change in a self-hosted Alpha's env file and, with --apply, writes it.
// It touches the ALPHA_FLAGS and COMPOSE_PROFILES lines only, and restarts nothing. From web/:
//
//   npx vite-node --script src/lib/pantry/change.ts local-inference-demo ../selfhost/.env [--apply] [--json]
//
// settings.ts decides what the two lines should say. Values in the env file are never printed: entries in
// the two lines that no block names are kept and counted. --json is one line, the last on stdout, because
// Alpha's Vite plugins may write there first; `tail -n 1` takes it.

import {
	closeSync,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	type Stats
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { load as loadYaml } from 'js-yaml';
import { z } from 'zod';
import { loadBlocks, loadProfile, PANTRY_DIR } from './load';
import type { Block } from './schema';
import { selfHostSettings, type Settings } from './settings';

const NAMES = ['ALPHA_FLAGS', 'COMPOSE_PROFILES'] as const;
type Name = (typeof NAMES)[number];

export type Change = {
	/** `ALPHA_FLAGS.<flag>` or `COMPOSE_PROFILES.<profile>`. */
	path: string;
	/** What the file says now and after; null when it does not name the flag or profile. */
	from: 'on' | 'off' | null;
	to: 'on' | 'off' | null;
	/** `none`: a Compose profile whose services all run, or all stay down, either way. */
	needs: 'restart-alpha' | 'start-service' | 'stop-service' | 'none';
};

export type Plan = {
	/** Each change, with the blocks behind it and the services it starts or stops. */
	changes: (Change & { blocks: string[]; services: string[] })[];
	/** Entries in each line that no block names. */
	kept: Record<Name, number>;
	/** The whole file after the change. */
	next: Buffer;
	/** Services no Compose profile asks for any more. */
	stop: string[];
};

/** A file this command will not touch. The message never holds a value. */
class Refusal extends Error {}

type Line = { index: number; head: string; quote: string; value: string; tail: string };

/** What a value may hold: printable ASCII without the characters Compose or Node treat as syntax. */
const PLAIN = '[ \\t!%&(-\\[\\]^_a-z{|}~]*?';

/**
 * Finds the one line that sets each name, reading the file as Compose does: a quoted value may run over
 * several lines, and what is inside it is not a setting. `lines` is latin1, so every byte is one character.
 */
function findLines(lines: string[]): Map<Name, Line> {
	const found = new Map<Name, Line>();
	let open: { quote: string; line: number } | undefined;
	for (const [index, raw] of lines.entries()) {
		const text = raw.replace(/\r$/, '');
		const name = NAMES.find((n) =>
			new RegExp(`^(?:\u00EF\u00BB\u00BF)?\\s*(?:export\\s+)?${n}(?![\\w.-])`).test(text)
		);
		if (name) {
			if (open)
				throw new Refusal(
					`line ${index + 1}: ${name} is inside the quoted value that starts on line ${open.line}`
				);
			const before = found.get(name);
			if (before)
				throw new Refusal(
					`line ${index + 1}: ${name} is already set on line ${before.index + 1}; keep one of them`
				);
			// Compose starts a comment only at a space and a #, and reads `NAME= # note` as the value "# note".
			const m = new RegExp(
				`^(\\s*(?:export +)?${name}=)(["']?)(${PLAIN})\\2([ \\t]*(?: #.*)?)$`
			).exec(text);
			if (!m || (!m[2] && !m[3].trim() && m[4].includes('#')))
				throw new Refusal(
					`line ${index + 1}: ${name} is not written as a plain ${name}=a,b line, so it cannot be rewritten safely`
				);
			found.set(name, { index, head: m[1], quote: m[2], value: m[3], tail: m[4] });
			continue;
		}
		let rest = text;
		if (!open) {
			const m = /^\s*(?:export\s+)?[^\s#=:]+\s*[=:]\s*(["'])/.exec(text);
			if (!m) continue;
			open = { quote: m[1], line: index + 1 };
			rest = text.slice(m[0].length);
		}
		if (rest.replace(/\\./g, '').includes(open.quote)) open = undefined;
	}
	if (open) throw new Refusal(`line ${open.line}: a quoted value starts here and never ends`);
	return found;
}

const entries = (value: string) =>
	value
		.split(',')
		.map((e) => e.trim())
		.filter(Boolean);
const flagOf = (entry: string) => entry.replace(/^[+-]/, '').trim();
/** As Alpha reads them (flags.ts, alphaFlagOverrides): a bare key is on, and the last mention wins. */
const flagStates = (list: string[]) =>
	new Map(list.map((e) => [flagOf(e), e.startsWith('-') ? ('off' as const) : ('on' as const)]));

/** Works out the change. `services` maps each service in selfhost/compose.yaml to its profiles. */
export function planChange(
	file: Buffer,
	settings: Pick<Settings, 'alphaFlags' | 'composeProfiles'>,
	blocks: Block[],
	services: Readonly<Record<string, string[]>>
): Plan {
	const lines = file.toString('latin1').split('\n');
	const found = findLines(lines);
	const env = parseEnv(file.toString('utf8'));
	for (const n of NAMES) {
		const line = found.get(n);
		if (env[n]?.trim() !== line?.value.trim())
			throw new Refusal(
				`${line ? `line ${line.index + 1}: ` : ''}${n} can be read in two ways, because of how this line or one above it is quoted`
			);
	}
	const now = {
		ALPHA_FLAGS: entries(found.get('ALPHA_FLAGS')?.value ?? ''),
		COMPOSE_PROFILES: entries(found.get('COMPOSE_PROFILES')?.value ?? '')
	};
	if (now.COMPOSE_PROFILES.includes('*'))
		throw new Refusal(
			`line ${found.get('COMPOSE_PROFILES')!.index + 1}: COMPOSE_PROFILES has a wildcard, so no profile can be added or removed`
		);

	const changes: Plan['changes'] = [];
	const flagBlocks = (f: string) =>
		blocks.filter((b) => b.alpha.flags.includes(f)).map((b) => b.id);
	const profileBlocks = (p: string) =>
		blocks.filter((b) => b.alpha.selfhost_profile === p).map((b) => b.id);

	const wantFlags = entries(settings.alphaFlags);
	const keptFlags = now.ALPHA_FLAGS.filter((e) => !flagBlocks(flagOf(e)).length);
	const [flagsNow, flagsNext] = [flagStates(now.ALPHA_FLAGS), flagStates(wantFlags)];
	for (const flag of [...new Set(blocks.flatMap((b) => b.alpha.flags))].sort()) {
		const [from, to] = [flagsNow.get(flag) ?? null, flagsNext.get(flag) ?? null];
		if (from !== to)
			changes.push({
				path: `ALPHA_FLAGS.${flag}`,
				from,
				to,
				needs: 'restart-alpha',
				blocks: flagBlocks(flag),
				services: []
			});
	}

	const want = settings.composeProfiles;
	const keptProfiles = now.COMPOSE_PROFILES.filter((p) => !profileBlocks(p).length);
	const nextProfiles = [...keptProfiles, ...want];
	// A service can sit in several profiles, so one leaving does not always stop it.
	const runs = (service: string, active: string[]) =>
		services[service].some((p) => active.includes(p));
	const names = Object.keys(services).filter((s) => services[s].length);
	const start = names.filter((s) => !runs(s, now.COMPOSE_PROFILES) && runs(s, nextProfiles));
	const stop = names.filter((s) => runs(s, now.COMPOSE_PROFILES) && !runs(s, nextProfiles));
	const known = blocks.flatMap((b) => b.alpha.selfhost_profile ?? []);
	for (const p of [...new Set(known)].sort()) {
		const [had, has] = [now.COMPOSE_PROFILES.includes(p), want.includes(p)];
		if (had === has) continue;
		if (has && !names.some((s) => services[s].includes(p)))
			throw new Refusal(`selfhost/compose.yaml has no service in the profile ${p}`);
		const moved = (has ? start : stop).filter((s) => services[s].includes(p));
		changes.push({
			path: `COMPOSE_PROFILES.${p}`,
			from: had ? 'on' : null,
			to: has ? 'on' : null,
			needs: !moved.length ? 'none' : has ? 'start-service' : 'stop-service',
			blocks: profileBlocks(p),
			services: moved
		});
	}

	const eol = lines[0].endsWith('\r') ? '\r\n' : '\n';
	const after = { ...env };
	const added: string[] = [];
	const values = {
		ALPHA_FLAGS: [...keptFlags, ...wantFlags].join(','),
		COMPOSE_PROFILES: nextProfiles.join(',')
	};
	for (const n of NAMES) {
		if (!changes.some((c) => c.path.startsWith(`${n}.`))) continue;
		after[n] = values[n];
		const line = found.get(n);
		if (!line) {
			added.push(`${n}=${values[n]}${eol}`);
			continue;
		}
		const quote = line.quote || (!values[n] && line.tail.includes('#') ? '"' : '');
		const cr = lines[line.index].endsWith('\r') ? '\r' : '';
		lines[line.index] = `${line.head}${quote}${values[n]}${quote}${line.tail}${cr}`;
	}
	let text = lines.join('\n');
	if (added.length) text += (text && !text.endsWith('\n') ? eol : '') + added.join('');
	const next = Buffer.from(text, 'latin1');

	// Whatever the rules above missed: every other setting must still read as it did.
	const reread = parseEnv(next.toString('utf8'));
	const keys = new Set([...Object.keys(after), ...Object.keys(reread)]);
	if ([...keys].some((k) => after[k] !== reread[k]))
		throw new Refusal('the change would alter how another line is read; edit the file by hand');

	return {
		changes,
		kept: { ALPHA_FLAGS: keptFlags.length, COMPOSE_PROFILES: keptProfiles.length },
		next,
		stop
	};
}

/** Writes a new file with the owner and permissions of `like`. Fails if `path` exists. */
function writeLike(path: string, data: Buffer, like: Stats): void {
	const fd = openSync(path, 'wx', 0o600);
	try {
		const made = fstatSync(fd);
		if (made.uid !== like.uid || made.gid !== like.gid) fchownSync(fd, like.uid, like.gid);
		fchmodSync(fd, like.mode & 0o7777);
		writeFileSync(fd, data);
		fsyncSync(fd);
	} catch (e) {
		rmSync(path, { force: true });
		throw e;
	} finally {
		closeSync(fd);
	}
}

/** Replaces `path` in one step, leaving the old bytes in `path + suffix`. Changes nothing if it throws. */
export function replaceFile(path: string, old: Buffer, next: Buffer, suffix: string): void {
	const like = statSync(path);
	const temp = `${path}.new-${process.pid}`;
	writeLike(temp, next, like);
	let backedUp = false;
	try {
		writeLike(path + suffix, old, like);
		backedUp = true;
		if (!readFileSync(path).equals(old))
			throw new Refusal('the env file changed while this ran; run it again');
		renameSync(temp, path);
	} catch (e) {
		rmSync(temp, { force: true });
		if (backedUp) rmSync(path + suffix, { force: true });
		throw e;
	}
}

function composeServices(): Record<string, string[]> {
	const file = join(PANTRY_DIR, '../selfhost/compose.yaml');
	const { services } = loadYaml(readFileSync(file, 'utf8')) as {
		services: Record<string, { profiles?: string[] }>;
	};
	return Object.fromEntries(Object.entries(services).map(([s, d]) => [s, d.profiles ?? []]));
}

function describeChange({
	path,
	from,
	to,
	needs,
	blocks,
	services
}: Plan['changes'][number]): string {
	const [name, key] = [path.slice(0, path.indexOf('.')), path.slice(path.indexOf('.') + 1)];
	const what =
		name === 'ALPHA_FLAGS'
			? `flag ${key}: ${from ?? 'not set'} -> ${to ?? 'not set'}`
			: `Compose profile ${key}: ${to ? 'added' : 'removed'}`;
	const effect = {
		'restart-alpha': 'restart Alpha',
		'start-service': `start ${services.join(', ')}`,
		'stop-service': `stop ${services.join(', ')}`,
		none: 'no service starts or stops'
	}[needs];
	return `  ${blocks.join(', ')}: ${what} (${effect})`;
}

const shell = (word: string) =>
	/^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** `up` starts and recreates, but leaves a service running once its profile is gone, so that takes `stop`. */
export function composeCommands(envFile: string, stop: string[]): string[] {
	const file = basename(envFile);
	const compose = file === '.env' ? 'docker compose' : `docker compose --env-file ${shell(file)}`;
	return [
		`cd ${shell(dirname(envFile))}`,
		`${compose} up -d`,
		...(stop.length ? [`${compose} stop ${stop.join(' ')}`] : [])
	];
}

const USAGE =
	'usage: npx vite-node --script src/lib/pantry/change.ts <profile> <env file> [--apply] [--json]';

/** The command. Returns the exit code: 0 when shown or written, 1 for a profile that cannot run, 2 for bad input. */
export function runChange(
	args: string[],
	out: (line: string) => void,
	err: (line: string) => void
): number {
	const options = args.filter((a) => a.startsWith('--'));
	const [name, envFile, ...extra] = args.filter((a) => !a.startsWith('--'));
	if (!name || !envFile || extra.length || options.some((o) => o !== '--apply' && o !== '--json')) {
		err(USAGE);
		return 2;
	}
	const json = options.includes('--json');
	const say = json ? err : out;
	try {
		// The file itself, so that replacing it leaves a symlink to it in place.
		const path = realpathSync(envFile);
		if (!statSync(path).isFile()) throw new Refusal(`${envFile} is not a regular file`);
		const old = readFileSync(path);
		const blocks = loadBlocks();
		// Without the two lines, so that settings.ts does not ask for the merge this command does.
		const {
			ALPHA_FLAGS: _flags,
			COMPOSE_PROFILES: _profiles,
			...env
		} = parseEnv(old.toString('utf8'));
		const settings = selfHostSettings(loadProfile(name), blocks, env);
		for (const w of settings.warnings) err(`warning: ${w}`);
		for (const e of settings.errors) err(`error: ${e}`);
		if (settings.errors.length) return 1;

		const { changes, kept, next, stop } = planChange(old, settings, blocks, composeServices());
		const apply = options.includes('--apply') && changes.length > 0;
		const suffix = `.before-${new Date().toISOString().replace(/[-:]/g, '')}`;
		if (apply) replaceFile(path, old, next, suffix);

		if (json)
			out(JSON.stringify(changes.map(({ path, from, to, needs }) => ({ path, from, to, needs }))));
		else for (const c of changes) out(describeChange(c));
		if (!changes.length) say('no changes');
		for (const n of NAMES)
			if (kept[n])
				say(`kept: ${kept[n]} ${n} ${kept[n] === 1 ? 'entry' : 'entries'} that no block names`);
		if (apply) {
			say(`written; the old file is ${(path === resolve(envFile) ? envFile : path) + suffix}`);
			say('nothing has restarted yet. Run, with any -f options you start the stack with:');
			for (const c of composeCommands(envFile, stop)) say(`  ${c}`);
		} else if (changes.length) say('nothing written; add --apply to write it');
		return 0;
	} catch (e) {
		err(`error: ${e instanceof z.ZodError ? z.prettifyError(e) : (e as Error).message}`);
		return 2;
	}
}

// vite-node's --script puts this file's path in argv[1], so importing the module runs nothing.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exitCode = runChange(process.argv.slice(2), console.log, console.error);
}
