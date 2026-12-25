// Checks a block someone submits against the listing rules that need no network.
// The rules are in pantry/spec/adapter-spec.md, "Listing checks". This covers part of them: a report always
// says what was not checked, so a pass is never read as "safe" or "approved".
// listing-cli.ts runs it from the command line.
//
// A submission is untrusted. It is read as data: nothing in it is run, imported, fetched or used as a path,
// and anything quoted from it in a report is escaped first.

import { lstatSync, readFileSync } from 'node:fs';
import { load as loadYaml, YAMLException } from 'js-yaml';
import { z } from 'zod';
import { Block } from './schema';

/** The slots version one opens (adapter-spec.md, "What version one opens"). */
export const OPEN_SLOTS: readonly string[] = ['tools', 'model', 'inference', 'speech'];

/** A real submission is a few KB. The limit keeps a hostile file from costing much to parse. */
export const MAX_BYTES = 64 * 1024;

/** A block manifest, plus the fields only a submission needs. */
export const Submission = Block.extend({
	/** Who answers for the adapter. `url` is a public page, such as a profile or a project. */
	maintainer: z.strictObject({ name: z.string(), url: z.string() }),
	/** Every container image the block runs, each `name@sha256:<digest>`. */
	images: z
		.array(z.string())
		.min(1, 'name at least one image, because a listing must be able to run'),
	/** Every weights file the block downloads. Write `[]` if there are none. */
	weights: z.array(z.strictObject({ url: z.string(), sha256: z.string(), license: z.string() }))
});
export type Submission = z.infer<typeof Submission>;

export type Check = 'Format' | 'Licence' | 'Supply chain';
export type Failure = { check: Check; reason: string };
export type Report = {
	passed: boolean;
	/** The first `MAX_SHOWN` problems. `more` counts the rest. */
	failures: Failure[];
	more: number;
	notChecked: string[];
};

/** A small file can repeat one mistake thousands of times, so a report lists only this many problems. */
export const MAX_SHOWN = 50;

/** What a pass does not cover. Part of every report. */
export const NOT_CHECKED: readonly string[] = [
	'Format: whether the id, title or names look like those of another block, project or person',
	'Licence: whether the declared licences match the licence files upstream',
	'Supply chain: whether the images are public, or exist at all',
	'Supply chain: whether each weights file matches its hash and really is the format its name says',
	'Supply chain: weights or other downloads the submission does not mention, including any inside an image',
	'Supply chain: a software bill of materials, and known vulnerabilities',
	'Behaviour: the block was not started, called or watched for the hosts it reaches',
	'Ownership: whether the submitter controls the repository and image names, and whether the maintainer agreed',
	'Bindings: whether the env vars, models and blocks it names exist'
];

/**
 * OSI-approved licence ids from the SPDX licence list of 2026-11-25, without the ids SPDX has deprecated
 * (`GPL-3.0` does not say whether later versions count; `GPL-3.0-only` does).
 */
export const OSI_APPROVED: ReadonlySet<string> = new Set(
	`
	0BSD AAL AFL-1.1 AFL-1.2 AFL-2.0 AFL-2.1 AFL-3.0 AGPL-3.0-only AGPL-3.0-or-later
	ALGLIB-Documentation Apache-1.1 Apache-2.0 APL-1.0 APSL-1.0 APSL-1.1 APSL-1.2 APSL-2.0
	Artistic-1.0 Artistic-1.0-cl8 Artistic-1.0-Perl Artistic-2.0 BlueOak-1.0.0 BSD-1-Clause
	BSD-2-Clause BSD-2-Clause-Patent BSD-3-Clause BSD-3-Clause-LBNL BSD-3-Clause-Open-MPI
	BSD-ask-to-endorse BSL-1.0 CAL-1.0 CAL-1.0-Combined-Work-Exception CATOSL-1.1 CDDL-1.0 CDDL-1.1
	CECILL-2.1 CERN-OHL-P-2.0 CERN-OHL-S-2.0 CERN-OHL-W-2.0 CNRI-Python CNRI-Python-GPL-Compatible
	CPAL-1.0 CPL-1.0 CUA-OPL-1.0 curl ECL-1.0 ECL-2.0 EFL-1.0 EFL-2.0 Entessa EPL-1.0 EPL-2.0
	EUDatagrid EUPL-1.1 EUPL-1.2 Fair Frameworx-1.0 GPL-2.0-only GPL-2.0-or-later GPL-3.0-only
	GPL-3.0-or-later HPND ICU Intel IPA IPL-1.0 ISC Jam LGPL-2.0-only LGPL-2.0-or-later
	LGPL-2.1-only LGPL-2.1-or-later LGPL-3.0-only LGPL-3.0-or-later LiLiQ-P-1.1 LiLiQ-R-1.1
	LiLiQ-Rplus-1.1 LPL-1.0 LPL-1.02 LPPL-1.3c MirOS MIT MIT-0 MIT-Modern-Variant Motosoto MPL-1.0
	MPL-1.1 MPL-2.0 MPL-2.0-no-copyleft-exception MS-PL MS-RL MulanPSL-2.0 Multics NASA-1.3 Naumen
	NCSA NGPL Nokia NPOSL-3.0 NTP OCLC-2.0 OFL-1.1 OFL-1.1-no-RFN OFL-1.1-RFN OGTSL OLDAP-2.8
	OLFL-1.3 OSC-1.0 OSET-PL-2.1 OSL-1.0 OSL-2.0 OSL-2.1 OSL-3.0 PHP-3.0 PHP-3.01 PostgreSQL
	Python-2.0 Python-2.0.1 QPL-1.0 RPL-1.1 RPL-1.5 RPSL-1.0 RSCPL SimPL-2.0 SISSL Sleepycat
	SPL-1.0 UCL-1.0 Unicode-3.0 Unicode-DFS-2016 Unlicense UPL-1.0 VSL-1.0 W3C W3C-20150513
	Watcom-1.0 WordNet Xnet Zlib ZPL-2.0 ZPL-2.1
	`
		.trim()
		.split(/\s+/)
);

const IMAGE_BY_DIGEST =
	/^[a-z0-9][a-z0-9._-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)*(?::\w[\w.-]*)?@sha256:[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Printable ASCII only, and short, so submitted text cannot forge report lines or drive a terminal. `##[`
 * starts a command for GitHub's runner anywhere in a line, so it is broken up too.
 */
const clean = (s: string, max: number) => {
	const cut = s.length > max ? `${s.slice(0, max)}...` : s;
	return cut
		.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
		.replace(/##\[/g, '#\\u0023[');
};
const quote = (s: string) => `"${clean(s, 120)}"`;

/**
 * The parsed URL if it is plain https, else null. `URL` repairs what it is given (it drops tabs, newlines
 * and outer spaces, and adds missing slashes), and another reader may not. So the text has to be right as
 * written: printable, no spaces or backslashes, and naming exactly the host that `URL` sees. That last part
 * also refuses a user name or password.
 */
function httpsUrl(s: string): URL | null {
	if (!/^https:\/\/[\x21-\x5b\x5d-\x7e]+$/.test(s) || !URL.canParse(s)) return null;
	const url = new URL(s);
	const host = s.slice('https://'.length).split(/[/?#]/, 1)[0];
	return host.toLowerCase() === url.host ? url : null;
}

/** Control, bidirectional, unassigned and other characters that show as nothing, and line separators. */
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/u;
/**
 * Hidden characters that ordinary writing needs: a joiner inside a word, as in Persian or Hindi, and the
 * selector that picks a form of a Chinese character, as in some Japanese names.
 */
const NEEDED =
	/(?<=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])[\p{L}\p{M}])(?<!\p{Default_Ignorable_Code_Point})[\u200c\u200d](?=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{L})|(?<=\p{Script=Han})[\ufe00-\ufe02\u{e0100}-\u{e01ef}]/gu;

const hasHidden = (s: string) => HIDDEN.test(s) && HIDDEN.test(s.replace(NEEDED, ''));

/** Every string in a parsed submission, with where it is. */
function* strings(value: unknown, at = ''): Generator<[at: string, text: string]> {
	if (typeof value === 'string') yield [at, value];
	else if (value && typeof value === 'object')
		for (const [key, v] of Object.entries(value)) yield* strings(v, at ? `${at}.${key}` : key);
}

/** Which check a schema problem belongs to, from where in the manifest it is. */
function checkFor(path: PropertyKey[]): Check {
	if (path[0] === 'upstream' && String(path[1]).startsWith('license')) return 'Licence';
	if (path[0] === 'weights' && path[2] === 'license') return 'Licence';
	return path[0] === 'images' || path[0] === 'weights' ? 'Supply chain' : 'Format';
}

/** Checks the text of a submission. `takenIds` are the ids of every block already in the Pantry. */
export function checkListing(text: string, takenIds: ReadonlySet<string>): Report {
	const failures: Failure[] = [];
	let more = 0;
	const fail = (check: Check, reason: string) => {
		if (failures.length < MAX_SHOWN) failures.push({ check, reason });
		else more++;
	};
	const stopped = (): Report => ({
		passed: false,
		failures,
		more,
		notChecked: [
			'Everything else in the three checks below: the manifest has to parse first, so there may be more to fix',
			...NOT_CHECKED
		]
	});

	if (Buffer.byteLength(text) > MAX_BYTES) {
		fail('Format', `the file is larger than ${MAX_BYTES / 1024} KB`);
		return stopped();
	}
	let data: unknown;
	try {
		data = loadYaml(text);
	} catch (e) {
		const why = e instanceof YAMLException ? e.reason : 'unreadable';
		fail('Format', `the file is not valid YAML: ${clean(why, 200)}`);
		return stopped();
	}
	const parsed = Submission.safeParse(data);
	if (!parsed.success) {
		for (const { path, message } of parsed.error.issues) {
			const at = path.length ? `${path.join('.')}: ` : '';
			fail(checkFor(path), clean(at + message, 200));
		}
		return stopped();
	}
	// The data as submitted, not `parsed.data`: Block's `z.url()` tidies an address, and the check has to see
	// what the file really says. The schema has just confirmed the shape.
	const s = data as Submission;

	if (takenIds.has(s.id)) fail('Format', `the id ${quote(s.id)} is already taken`);
	if (s.id.split('.')[0] !== s.slot)
		fail('Format', `the slot ${quote(s.slot)} does not match the id ${quote(s.id)}`);
	if (!OPEN_SLOTS.includes(s.slot))
		fail('Format', `the slot ${quote(s.slot)} is not open; use one of ${OPEN_SLOTS.join(', ')}`);
	if (s.status !== 'candidate')
		fail('Format', `status is ${quote(s.status)}; a submission is always "candidate"`);
	for (const [at, text] of strings(s))
		// Notes may run over several lines. Nothing else may.
		if (hasHidden(at === 'notes' ? text.replace(/\n/g, '') : text))
			fail('Format', `${at} ${quote(text)} holds a control or invisible character`);
	for (const [at, text] of [
		['title', s.title],
		['summary', s.summary],
		['maintainer.name', s.maintainer.name],
		['upstream.project', s.upstream.project]
	])
		if (!/[\p{L}\p{N}]/u.test(text.replace(/\p{Default_Ignorable_Code_Point}/gu, '')))
			fail('Format', `${at} ${quote(text)} has no letter or number in it`);
	if (!httpsUrl(s.maintainer.url))
		fail('Format', `maintainer.url ${quote(s.maintainer.url)} is not a plain https address`);
	if (!httpsUrl(s.upstream.url))
		fail('Format', `upstream.url ${quote(s.upstream.url)} is not a plain https address`);
	const flags = s.alpha.flags;
	if (flags.length)
		fail(
			'Format',
			`alpha.flags names ${flags.slice(0, 5).map(quote).join(', ')}${flags.length > 5 ? ` and ${flags.length - 5} more` : ''}; leave it empty, because a submission cannot use Alpha's flags`
		);

	const licence = (where: string, id: string) => {
		if (!OSI_APPROVED.has(id))
			fail('Licence', `${where} ${quote(id)} is not a current SPDX id of an OSI-approved licence`);
	};
	licence('upstream.license', s.upstream.license);
	s.weights.forEach((w, i) => licence(`weights.${i}.license`, w.license));
	if (s.upstream.license_checked !== null)
		fail(
			'Licence',
			'upstream.license_checked must be null; a Pantry reviewer sets it, not the submitter'
		);

	s.images.forEach((image, i) => {
		if (!IMAGE_BY_DIGEST.test(image))
			fail(
				'Supply chain',
				`images.${i} ${quote(image)} is not pinned by digest; write name@sha256:<64 hex digits>`
			);
	});
	if (s.slot === 'model' && !s.weights.length)
		fail('Supply chain', 'weights is empty; a model block must name its weights files');
	s.weights.forEach((w, i) => {
		const url = httpsUrl(w.url);
		if (!url) fail('Supply chain', `weights.${i}.url ${quote(w.url)} is not a plain https address`);
		else if (!/\.(gguf|safetensors)$/i.test(url.pathname))
			fail('Supply chain', `weights.${i}.url ${quote(w.url)} is not a .gguf or .safetensors file`);
		if (!SHA256.test(w.sha256))
			fail(
				'Supply chain',
				`weights.${i}.sha256 ${quote(w.sha256)} is not a SHA-256 hash (64 lowercase hex digits)`
			);
	});

	return { passed: failures.length === 0, failures, more, notChecked: [...NOT_CHECKED] };
}

/** Reads and checks a submission file. A link is refused, so it cannot point the check at another file. */
export function checkListingFile(file: string, takenIds: ReadonlySet<string>): Report {
	const refuse = (reason: string): Report => ({
		passed: false,
		failures: [{ check: 'Format', reason }],
		more: 0,
		notChecked: ['Everything else: the file was not read', ...NOT_CHECKED]
	});
	let bytes: Buffer;
	try {
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat) return refuse('there is no such file');
		if (!stat.isFile()) return refuse('it is not a regular file');
		if (stat.size > MAX_BYTES) return refuse(`the file is larger than ${MAX_BYTES / 1024} KB`);
		bytes = readFileSync(file);
	} catch {
		return refuse('the file could not be opened');
	}
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return refuse('it is not UTF-8 text');
	}
	return checkListing(text, takenIds);
}

export function formatReport({ passed, failures, more, notChecked }: Report): string {
	const total = failures.length + more;
	return [
		passed
			? 'PASS: the offline part of the listing checks. This is not an approval, and not a finding that the block is safe.'
			: `FAIL: ${total} ${total === 1 ? 'problem' : 'problems'}`,
		...failures.map((f) => `  ${f.check}: ${f.reason}`),
		...(more ? [`  and ${more} more, not shown`] : []),
		'',
		'Not checked:',
		...notChecked.map((n) => `  ${n}`)
	].join('\n');
}
