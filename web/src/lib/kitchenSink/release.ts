// A Kitchen Sink release: exactly what to fetch for each block, and the check that refuses one with a gap.
// kitchen-sink/releases/README.md is the prose version of this file; change both together.
//
// The schema lets a digest, hash, size or licence date be left out, so a draft can be written down before
// everything is known. checkRelease refuses whatever is left out, so a draft cannot pass for a release.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { z } from 'zod';
import { KITCHEN_SINK_DIR } from './load';
import { BLOCK_ID, type Block, type Profile } from './schema';

export const PLATFORMS = ['linux/amd64', 'linux/arm64'] as const;
export const Platform = z.enum(PLATFORMS);
export type Platform = z.infer<typeof Platform>;

const Bytes = z.number().int().positive();

export const Licence = z.strictObject({
	/** SPDX id, or LicenseRef-*, as the upstream states it. */
	id: z.string().min(1),
	/** ISO date a person read it. Quote it in YAML. */
	checked: z.iso.date().optional()
});
export type Licence = z.infer<typeof Licence>;

export const ReleaseImage = z.strictObject({
	/** Repository without a tag or digest. */
	image: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/),
	version: z.string().min(1),
	/** The multi-platform index, so one digest covers every platform. */
	digest: z
		.string()
		.regex(/^sha256:[0-9a-f]{64}$/)
		.optional(),
	/** Compressed bytes a pull downloads, per platform. */
	bytes: z.partialRecord(Platform, Bytes),
	/** Only when it is not the block's own licence. */
	license: Licence.optional()
});
export type ReleaseImage = z.infer<typeof ReleaseImage>;

export const ReleaseFile = z.strictObject({
	name: z.string().min(1),
	url: z.url({ protocol: /^https$/ }),
	version: z.string().min(1).optional(),
	sha256: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
	bytes: Bytes.optional(),
	/** Only when it is not the block's own licence. */
	license: Licence.optional()
});
export type ReleaseFile = z.infer<typeof ReleaseFile>;

export const ReleaseBlock = z.strictObject({
	version: z.string().min(1),
	license: Licence,
	images: z.array(ReleaseImage),
	files: z.array(ReleaseFile),
	/** What this block fetches that the release cannot name yet, one line each. */
	unknown: z.array(z.string().min(1)).optional()
});
export type ReleaseBlock = z.infer<typeof ReleaseBlock>;

export const Release = z.strictObject({
	/** `YYYY.MM`, the file's name. Quote it in YAML, as in a profile. */
	release: z.string().regex(/^\d{4}\.(0[1-9]|1[0-2])$/),
	status: z.enum(['draft', 'released']),
	/** Bytes to download for each profile, on each platform. checkRelease adds them up again. */
	download_bytes: z.record(z.string(), z.record(Platform, Bytes)),
	blocks: z.record(z.string().regex(BLOCK_ID), ReleaseBlock)
});
export type Release = z.infer<typeof Release>;

export function loadRelease(name: string, root = KITCHEN_SINK_DIR): Release {
	const r = Release.safeParse(
		loadYaml(readFileSync(join(root, 'releases', `${name}.yaml`), 'utf8'))
	);
	if (!r.success) throw new Error(`releases/${name}.yaml: ${r.error.message}`);
	if (r.data.release !== name)
		throw new Error(`releases/${name}.yaml: release is ${r.data.release}; name the file after it`);
	return r.data;
}

/** The blocks a profile deploys. Dark ones count: dark means deployed. */
export const deployedBlocks = (profile: Profile): string[] =>
	Object.entries(profile.flags)
		.filter(([, state]) => state !== 'off')
		.map(([id]) => id);

/**
 * Known bytes to download for a profile. An image or file two blocks share is counted once. Two different
 * images can still share layers, so the real download can be smaller. Sizes left out are not counted.
 */
export function downloadBytes(release: Release, profile: Profile, platform: Platform): number {
	const sizes = new Map<string, number>();
	for (const id of deployedBlocks(profile)) {
		const block = release.blocks[id];
		for (const i of block?.images ?? [])
			sizes.set(i.digest ?? `${i.image}:${i.version}`, i.bytes[platform] ?? 0);
		for (const f of block?.files ?? []) sizes.set(f.sha256 ?? f.url, f.bytes ?? 0);
	}
	return [...sizes.values()].reduce((a, b) => a + b, 0);
}

/** Everything that stops this release from being used for this profile. Empty means it can be. */
export function checkRelease(
	release: Release,
	profileName: string,
	profile: Profile,
	blocks: Block[]
): string[] {
	const errors: string[] = [];
	const manifests = new Map(blocks.map((b) => [b.id, b]));

	if (release.status === 'draft') errors.push('release: still a draft');
	if (profile.kitchen_sink !== release.release)
		errors.push(
			`release: this is ${release.release}, but ${profileName} pins ${profile.kitchen_sink}`
		);

	for (const id of deployedBlocks(profile))
		if (!Object.hasOwn(release.blocks, id))
			errors.push(`${id}: ${profileName} needs it, but the release lacks it`);

	const dated = (where: string, licence: Licence) => {
		if (!licence.checked) errors.push(`${where}: no date for reading the ${licence.id} licence`);
	};

	// One digest or hash is one download, so every block that lists it must give it the same size.
	const seen = new Map<string, { id: string; bytes: number }>();
	const sameSize = (id: string, where: string, key: string, bytes: number | undefined) => {
		if (bytes === undefined) return;
		const first = seen.get(key);
		if (!first) seen.set(key, { id, bytes });
		else if (first.bytes !== bytes)
			errors.push(
				`${where}: size is ${bytes}, but ${first.id} gives the same download ${first.bytes}`
			);
	};

	for (const [id, b] of Object.entries(release.blocks)) {
		const manifest = manifests.get(id);
		if (!manifest) errors.push(`${id}: no such block`);
		else {
			const { license, license_checked } = manifest.upstream;
			if (b.license.id !== license)
				errors.push(`${id}: licence is ${b.license.id}, but its manifest says ${license}`);
			if (b.license.checked && b.license.checked !== license_checked)
				errors.push(
					`${id}: licence read ${b.license.checked}, but its manifest says ${license_checked ?? 'never'}`
				);
			// A model block served from its own host has nothing to download.
			if (!b.images.length && !b.files.length && !manifest.alpha.models?.length)
				errors.push(`${id}: no image or file to download`);
		}
		dated(id, b.license);

		for (const i of b.images) {
			const where = `${id}: image ${i.image}`;
			if (!i.digest) errors.push(`${where}: no digest`);
			for (const p of PLATFORMS)
				if (i.bytes[p] === undefined) errors.push(`${where}: no size for ${p}`);
				else if (i.digest) sameSize(id, `${where} on ${p}`, `${i.digest} ${p}`, i.bytes[p]);
			if (i.license) dated(where, i.license);
		}
		for (const f of b.files) {
			const where = `${id}: file ${f.name}`;
			if (!f.sha256) errors.push(`${where}: no hash`);
			if (f.bytes === undefined) errors.push(`${where}: no size`);
			if (f.sha256) sameSize(id, where, f.sha256, f.bytes);
			if (f.license) dated(where, f.license);
		}
		for (const u of b.unknown ?? []) errors.push(`${id}: not known yet: ${u}`);
	}

	const total = release.download_bytes[profileName];
	if (!total) errors.push(`release: no download size for ${profileName}`);
	else
		for (const p of PLATFORMS) {
			const sum = downloadBytes(release, profile, p);
			if (total[p] !== sum)
				errors.push(
					`release: download size on ${p} is ${total[p]}, but its parts add up to ${sum}`
				);
		}
	return errors;
}
