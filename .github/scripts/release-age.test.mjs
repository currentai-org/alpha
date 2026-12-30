// pnpm refuses a package version younger than the window in pnpm-workspace.yaml, and installs one a named exclusion
// lets through.
//
//   node .github/scripts/release-age.test.mjs
//
// It runs the repository's own pnpm and minimumReleaseAge settings against a registry on this machine that holds
// two made-up packages, each with a version from last year and one published an hour ago. It also checks that every
// exclusion in the repository names one exact version and says when to remove it.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKSPACES = ['pnpm-workspace.yaml', 'shared/icons/pnpm-workspace.yaml'];
const OLD = '1.0.0';
const NEW = '1.0.1';
const work = mkdtempSync(join(tmpdir(), 'release-age-'));
let failures = 0;

function check(name, ok, detail) {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
	if (detail) console.log(detail.trim().replace(/^/gm, '       '));
	if (!ok) failures++;
}

/** A package tarball holding only package.json. */
function tarball(name, version) {
	const body = Buffer.from(JSON.stringify({ name, version }));
	const head = Buffer.alloc(512);
	const put = (text, at) => head.write(text, at, 'latin1');
	put('package/package.json', 0);
	put('0000644\0', 100);
	put('0000000\0', 108);
	put('0000000\0', 116);
	put(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
	put('00000000000\0', 136);
	put('        0', 148);
	put('ustar\x0000', 257);
	put(`${head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
	const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
	return gzipSync(Buffer.concat([head, body, padding, Buffer.alloc(1024)]));
}

const registry = createServer((req, res) => {
	const [, name, , file] = decodeURIComponent(req.url).split('/');
	if (!['too-new', 'late-fix'].includes(name)) return res.writeHead(404).end('{}');
	if (file) return res.end(tarball(name, file.slice(name.length + 1, -'.tgz'.length)));
	const url = `http://127.0.0.1:${registry.address().port}`;
	const versions = {};
	for (const version of [OLD, NEW]) {
		const integrity = `sha512-${createHash('sha512').update(tarball(name, version)).digest('base64')}`;
		versions[version] = { name, version, dist: { integrity, tarball: `${url}/${name}/-/${name}-${version}.tgz` } };
	}
	const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
	const lastYear = new Date(Date.now() - 365 * 86_400_000).toISOString();
	res.setHeader('content-type', 'application/json');
	res.end(
		JSON.stringify({
			name,
			versions,
			'dist-tags': { latest: NEW },
			modified: hourAgo,
			time: { created: lastYear, modified: hourAgo, [OLD]: lastYear, [NEW]: hourAgo }
		})
	);
});

/** The minimumReleaseAge settings of a workspace file, as written, without its exclusions. */
function settings(file) {
	return readFileSync(join(root, file), 'utf8')
		.split('\n')
		.filter((line) => /^minimumReleaseAge(Strict)?:/.test(line))
		.join('\n');
}

let project = 0;
/** Runs `pnpm install` for one dependency; returns its exit code, output and the lockfile it wrote. */
async function install(workspace, dependency, range, { exclude, lockfile } = {}) {
	const dir = join(work, `p${project++}`);
	mkdirSync(dir);
	const { packageManager } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', private: true, packageManager, dependencies: { [dependency]: range } }));
	writeFileSync(join(dir, '.npmrc'), `registry=http://127.0.0.1:${registry.address().port}/\n`);
	const excluded = exclude ? `minimumReleaseAgeExclude:\n  - '${exclude}'\n` : '';
	writeFileSync(join(dir, 'pnpm-workspace.yaml'), `packages: []\n${settings(workspace)}\n${excluded}`);
	if (lockfile) writeFileSync(join(dir, 'pnpm-lock.yaml'), lockfile);
	const args = ['install', lockfile ? '--frozen-lockfile' : '--no-frozen-lockfile', `--store-dir=${join(work, 'store')}`];
	const env = { ...process.env, XDG_CACHE_HOME: join(work, 'cache') };
	const child = spawn('pnpm', args, { cwd: dir, env });
	let output = '';
	child.stdout.on('data', (chunk) => (output += chunk));
	child.stderr.on('data', (chunk) => (output += chunk));
	const code = await new Promise((done, fail) => child.on('close', done).on('error', fail));
	let written = '';
	try {
		written = readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8');
	} catch {
		// a refused install writes none
	}
	return { code, output, lockfile: written };
}

/** What is wrong with a workspace file's exclusions: each needs one exact version and a removal date beside it. */
function badExclusions(text) {
	const block = /^minimumReleaseAgeExclude:\n((?:[ \t]+.*\n?|\n)*)/m.exec(text)?.[1] ?? '';
	const bad = [];
	let comment = '';
	for (const line of block.split('\n')) {
		if (/^\s*#/.test(line)) comment += line;
		else if (/^\s*-/.test(line)) {
			const entry = line.replace(/^\s*-\s*/, '').replace(/\s+#.*/, '').replace(/['"]/g, '');
			if (!/^(@[^/]+\/)?[^@*]+@\d+\.\d+\.\d+[\w.+-]*$/.test(entry)) bad.push(`${entry}: name one exact version`);
			if (!/remove after \d{4}-\d{2}-\d{2}/i.test(comment + line)) bad.push(`${entry}: say "remove after YYYY-MM-DD"`);
			comment = '';
		}
	}
	return bad;
}

await new Promise((done) => registry.listen(0, '127.0.0.1', done));
try {
	for (const workspace of WORKSPACES) {
		console.log(`${workspace}: ${settings(workspace).replaceAll('\n', ', ')}`);
		const refused = await install(workspace, 'too-new', NEW);
		const why = refused.output.split('\n').find((line) => line.includes('minimumReleaseAge constraint'));
		check('a version published an hour ago is refused', refused.code !== 0 && Boolean(why), why ?? refused.output);

		const older = await install(workspace, 'too-new', `^${OLD}`);
		check('a range takes the newest version old enough', older.code === 0 && older.lockfile.includes(`too-new@${OLD}`), older.code ? older.output : '');

		const fix = await install(workspace, 'late-fix', NEW, { exclude: `late-fix@${NEW}` });
		check('a fix an exclusion names is installed', fix.code === 0 && fix.lockfile.includes(`late-fix@${NEW}`), fix.code ? fix.output : `late-fix@${NEW} installed`);

		const bad = badExclusions(readFileSync(join(root, workspace), 'utf8'));
		check('every exclusion names one version and says when to remove it', bad.length === 0, bad.join('\n'));

		if (process.env.TRY_FROZEN) {
			const frozen = await install(workspace, 'late-fix', NEW, { lockfile: fix.lockfile });
			console.log(`frozen lockfile holding ${NEW}, no exclusion: exit ${frozen.code}\n${frozen.output}`);
		}
	}
	const sample = "minimumReleaseAgeExclude:\n  # GHSA-1. Remove after 2030-01-08.\n  - good@1.2.3\n  - '@s/undated@1.2.3'\n  # Remove after 2030-01-08.\n  - any-version\n";
	const found = badExclusions(sample);
	check('an exclusion with no date, or for every version, is refused', found.length === 2 && found[0].startsWith('@s/undated') && found[1].startsWith('any-version'), found.join('\n'));
} finally {
	registry.close();
	rmSync(work, { recursive: true, force: true });
}
if (failures) {
	console.log(`${failures} case(s) failed`);
	process.exit(1);
}
console.log('all cases pass');
