// Downloads what a release lists for a profile into a bundle directory, straight from each upstream.
// pantry/download/README.md is the prose version; pantry/download/load.sh reads the bundle.
//
// Nothing reaches its final name before its hash matches the release, so a file that is in place is good,
// and a run that stopped picks up from there. SHA256SUMS comes last, whole: without it, load.sh refuses.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, rmSync, statSync } from 'node:fs';
import { copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { deployedBlocks, type Licence, type Platform, type Release } from './release';
import type { Profile } from './schema';

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface Item {
	kind: 'image' | 'file';
	/** Every block that lists it. One download serves them all. */
	blocks: string[];
	name: string;
	license: Licence;
	bytes?: number;
	/** An image's digest or a file's hash, as 64 hex digits. Without one the item is never fetched. */
	sha256?: string;
	/** A file's address. */
	url?: string;
	/** Where a file goes in the bundle: one path for each block. */
	paths: string[];
}

/** The images the base stack always runs. No block owns them, so no release lists them. */
export const BASE_STACK =
	"the base stack's own images: Alpha, Postgres and deunhealth, which restarts unhealthy services";

/** A name that stays inside the directory it is joined to. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** What a profile downloads, once per digest or hash, in the release's order. Dark blocks count. */
export function planItems(release: Release, profile: Profile, platform: Platform): Item[] {
	const items = new Map<string, Item>();
	const paths = new Set<string>();
	const add = (key: string, block: string, item: Omit<Item, 'blocks'>) => {
		const same = items.get(key);
		if (!same) items.set(key, { ...item, blocks: [block] });
		else {
			if (!same.blocks.includes(block)) same.blocks.push(block);
			same.paths.push(...item.paths);
		}
	};
	for (const id of deployedBlocks(profile)) {
		const block = Object.hasOwn(release.blocks, id) ? release.blocks[id] : undefined;
		for (const i of block?.images ?? [])
			add(`image ${i.image}@${i.digest ?? i.version}`, id, {
				kind: 'image',
				name: i.image,
				license: i.license ?? block!.license,
				bytes: i.bytes[platform],
				sha256: i.digest?.slice('sha256:'.length),
				paths: []
			});
		for (const f of block?.files ?? []) {
			if (!PLAIN_NAME.test(f.name)) throw new Error(`${id}: "${f.name}" is not a plain file name`);
			const path = `files/${id}/${f.name}`;
			if (paths.has(path)) throw new Error(`${id}: two files are named ${f.name}`);
			paths.add(path);
			add(`file ${f.sha256 ?? f.url}`, id, {
				kind: 'file',
				name: f.name,
				license: f.license ?? block!.license,
				bytes: f.bytes,
				sha256: f.sha256,
				url: f.url,
				paths: [path]
			});
		}
	}
	return [...items.values()];
}

/** What the bundle will not hold, one line each. */
export function leftOut(release: Release, profile: Profile, items: Item[]): string[] {
	return [
		BASE_STACK,
		...items
			.filter((i) => !i.sha256)
			.map(
				(i) => `${i.blocks.join(', ')}: ${i.kind} ${i.name}, which the release gives no hash for`
			),
		...deployedBlocks(profile).flatMap((id) =>
			Object.hasOwn(release.blocks, id)
				? (release.blocks[id].unknown ?? []).map((u) => `${id}: ${u}`)
				: [`${id}: everything, because the release lacks this block`]
		)
	];
}

export function formatBytes(n: number | undefined): string {
	if (n === undefined) return 'unknown';
	if (n < 1000) return `${n} B`;
	const units = ['kB', 'MB', 'GB', 'TB'];
	let i = -1;
	do {
		n /= 1000;
		i++;
	} while (n >= 999.5 && i < units.length - 1);
	return `${n.toFixed(n < 10 ? 2 : n < 100 ? 1 : 0)} ${units[i]}`;
}

async function sha256Of(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0);

/**
 * Puts one download at `path`, or throws. What arrived so far waits in `path.part`, so the next run asks
 * only for the rest. Returns false when a good copy was already there.
 */
async function download(
	get: (headers: Record<string, string>) => Promise<Response>,
	path: string,
	want: { sha256: string; bytes?: number; label: string }
): Promise<boolean> {
	if (existsSync(path)) {
		if ((await sha256Of(path)) === want.sha256) return false;
		rmSync(path);
	}
	await mkdir(dirname(path), { recursive: true });
	const part = `${path}.part`;
	if (want.bytes !== undefined && sizeOf(part) > want.bytes) rmSync(part);

	if (want.bytes === undefined || sizeOf(part) < want.bytes) {
		const have = sizeOf(part);
		const res = await get(have ? { Range: `bytes=${have}-` } : {}).catch((e: unknown) => {
			// What fetch throws when it never got an answer; the reason is one level down.
			if (e instanceof TypeError)
				throw new Error(`${want.label}: no answer; run it again to carry on`, {
					cause: e.cause ?? e
				});
			throw e;
		});
		if (res.status === 416) {
			await res.body?.cancel();
			rmSync(part, { force: true });
			throw new Error(
				`${want.label}: the server could not resume; run it again to start this one over`
			);
		}
		if (!res.ok || !res.body) {
			await res.body?.cancel();
			throw new Error(`${want.label}: HTTP ${res.status} from ${new URL(res.url).host}`);
		}
		// A server that ignores Range sends the whole file with 200, so start over.
		const resumed =
			res.status === 206 && !!res.headers.get('content-range')?.startsWith(`bytes ${have}-`);
		if (res.status === 206 && !resumed) {
			await res.body.cancel();
			throw new Error(`${want.label}: the server sent a different part than the one asked for`);
		}
		let size = resumed ? have : 0;
		const limit = new Transform({
			transform(chunk: Buffer, _, done) {
				size += chunk.length;
				if (want.bytes !== undefined && size > want.bytes)
					done(new Error(`${want.label}: larger than the ${want.bytes} bytes expected`));
				else done(null, chunk);
			}
		});
		try {
			await pipeline(
				Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
				limit,
				createWriteStream(part, { flags: resumed ? 'a' : 'w' })
			);
		} catch (e) {
			if (want.bytes !== undefined && size > want.bytes) {
				rmSync(part, { force: true });
				throw e;
			}
			// The disk, not the network: running it again would not help.
			if ((e as NodeJS.ErrnoException).path || (e as NodeJS.ErrnoException).syscall === 'write')
				throw new Error(`${want.label}: could not write it to disk`, { cause: e });
			throw new Error(`${want.label}: the download broke off; run it again to carry on`, {
				cause: e
			});
		}
		if (want.bytes !== undefined && size < want.bytes)
			throw new Error(
				`${want.label}: ${size} of ${want.bytes} bytes arrived; run it again to carry on`
			);
	}

	const got = await sha256Of(part);
	if (got !== want.sha256) {
		rmSync(part);
		throw new Error(`${want.label}: wrong hash. Expected ${want.sha256}, got ${got}. Deleted it.`);
	}
	await rename(part, path);
	return true;
}

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Descriptor = z.object({
	mediaType: z.string(),
	digest: Digest,
	size: z.number().int().min(0)
});
type Descriptor = z.infer<typeof Descriptor>;
const ImageIndex = z.object({
	manifests: z.array(
		Descriptor.extend({
			platform: z.object({ os: z.string(), architecture: z.string() }).optional()
		})
	)
});
const ImageManifest = z.object({ config: Descriptor, layers: z.array(Descriptor) });

const MANIFEST_TYPES = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.docker.distribution.manifest.v2+json'
].join(', ');

/** Anonymous reads from one repository, with the token its registry hands to anyone who asks. */
function registry(fetch: Fetch, image: string) {
	const slash = image.indexOf('/');
	const host = image.slice(0, slash);
	if (slash < 0 || !host.includes('.'))
		throw new Error(`${image}: name its registry, such as docker.io`);
	const repo = image.slice(slash + 1);
	const base = `https://${host === 'docker.io' ? 'registry-1.docker.io' : host}/v2/${repo}`;
	let token: string | undefined;

	return async (path: string, headers: Record<string, string>): Promise<Response> => {
		const ask = () =>
			fetch(`${base}/${path}`, {
				headers: token ? { ...headers, Authorization: `Bearer ${token}` } : headers
			});
		const res = await ask();
		if (res.status !== 401) return res;
		await res.body?.cancel();
		// Tokens last minutes and a large image takes longer, so any request may have to ask again.
		const challenge = res.headers.get('www-authenticate') ?? '';
		const field = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(challenge)?.[1];
		const realm = field('realm');
		if (!/^Bearer /i.test(challenge) || !realm?.startsWith('https://'))
			throw new Error(`${image}: ${host} wants a sign-in this command does not know`);
		const url = new URL(realm);
		url.searchParams.set('scope', `repository:${repo}:pull`);
		const service = field('service');
		if (service) url.searchParams.set('service', service);
		const answer = await fetch(url.href);
		if (!answer.ok) throw new Error(`${image}: HTTP ${answer.status} from ${url.host}`);
		const body = z
			.object({ token: z.string().optional(), access_token: z.string().optional() })
			.parse(await answer.json());
		token = body.token ?? body.access_token;
		return ask();
	};
}

interface PulledImage {
	/** `docker load` restores tags, not digests, so the tag names the digest, as selfhost/bundle.sh does. */
	tag: string;
	manifest: Descriptor;
	config: string;
	layers: string[];
	/** Every blob in the bundle that belongs to it. */
	blobs: string[];
	bytes: number;
}

const blobPath = (digest: string) => `blobs/sha256/${digest.slice('sha256:'.length)}`;

async function pullImage(
	fetch: Fetch,
	item: Item & { sha256: string },
	platform: Platform,
	dir: string,
	log: (line: string) => void
): Promise<PulledImage> {
	const ask = registry(fetch, item.name);
	const blob = async (d: { digest: string; size?: number }, path: string, what: string) => {
		const label = `image ${item.name}, ${what} ${d.digest.slice(0, 19)}`;
		const target = join(dir, 'images', blobPath(d.digest));
		const fresh = await download(
			(headers) => ask(path, { ...headers, Accept: MANIFEST_TYPES }),
			target,
			{ sha256: d.digest.slice('sha256:'.length), bytes: d.size, label }
		);
		if (what === 'layer') log(`${fresh ? 'ok  ' : 'have'} ${label} ${formatBytes(d.size)}`);
		return target;
	};
	const manifest = async (d: { digest: string; size?: number }) =>
		JSON.parse(await readText(await blob(d, `manifests/${d.digest}`, 'manifest'))) as unknown;

	const index = ImageIndex.safeParse(await manifest({ digest: `sha256:${item.sha256}` }));
	if (!index.success)
		throw new Error(`image ${item.name}: its digest does not name a multi-platform index`);
	const chosen = index.data.manifests.find(
		(m) => m.platform && `${m.platform.os}/${m.platform.architecture}` === platform
	);
	if (!chosen) throw new Error(`image ${item.name}: has no build for ${platform}`);
	const { config, layers } = ImageManifest.parse(await manifest(chosen));
	await blob(config, `blobs/${config.digest}`, 'config');
	for (const layer of new Map(layers.map((l) => [l.digest, l])).values())
		await blob(layer, `blobs/${layer.digest}`, 'layer');

	return {
		tag: `${item.name}:bundle-${item.sha256.slice(0, 16)}`,
		manifest: { mediaType: chosen.mediaType, digest: chosen.digest, size: chosen.size },
		config: config.digest,
		layers: layers.map((l) => l.digest),
		blobs: [chosen.digest, config.digest, ...layers.map((l) => l.digest)],
		bytes: [config, ...layers].reduce((sum, d) => sum + d.size, 0)
	};
}

const readText = async (path: string) => {
	const chunks: Buffer[] = [];
	for await (const chunk of createReadStream(path)) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
};

export interface PullOptions {
	release: Release;
	profile: Profile;
	platform: Platform;
	dir: string;
	/** load.sh, which travels in the bundle so the other machine needs only Docker. */
	loader: string;
	fetch?: Fetch;
	log?: (line: string) => void;
}

/** Fetches everything the release gives a hash for. Returns what it left out. */
export async function pull(options: PullOptions): Promise<string[]> {
	const { release, profile, platform, dir, loader, fetch = globalThis.fetch } = options;
	const log = options.log ?? (() => {});
	const items = planItems(release, profile, platform);
	const missing = leftOut(release, profile, items);
	const inDir = (path: string) => join(dir, path);

	await mkdir(dir, { recursive: true });
	rmSync(inDir('SHA256SUMS'), { force: true });

	const sums = new Map<string, string>();
	const images: PulledImage[] = [];
	for (const item of items) {
		const { sha256 } = item;
		if (!sha256) {
			log(`skip ${item.kind} ${item.name}: the release gives no hash for it`);
			continue;
		}
		log(`get  ${item.kind} ${item.name} ${formatBytes(item.bytes)}`);
		if (item.kind === 'image') {
			const image = await pullImage(fetch, { ...item, sha256 }, platform, dir, log);
			if (item.bytes !== undefined && image.bytes !== item.bytes)
				log(
					`note image ${item.name}: the release says ${item.bytes} bytes, but its manifest adds up to ${image.bytes}`
				);
			images.push(image);
			for (const d of image.blobs) sums.set(`images/${blobPath(d)}`, d.slice('sha256:'.length));
			continue;
		}
		const [first, ...copies] = item.paths;
		const label = `file ${item.name}`;
		const fresh = await download((headers) => fetch(item.url!, { headers }), inDir(first), {
			sha256,
			bytes: item.bytes,
			label
		});
		log(`${fresh ? 'ok  ' : 'have'} ${label}`);
		sums.set(first, sha256);
		for (const copy of copies) {
			await mkdir(dirname(inDir(copy)), { recursive: true });
			await copyFile(inDir(first), inDir(copy));
			sums.set(copy, sha256);
		}
	}

	const write = async (path: string, text: string) => {
		await mkdir(dirname(inDir(path)), { recursive: true });
		await writeFile(inDir(path), text);
		sums.set(path, createHash('sha256').update(text).digest('hex'));
	};
	if (images.length) {
		// Both layouts over the same blobs: OCI for Docker's containerd store, manifest.json for the older one.
		await write('images/oci-layout', '{"imageLayoutVersion":"1.0.0"}');
		await write(
			'images/index.json',
			JSON.stringify({
				schemaVersion: 2,
				mediaType: 'application/vnd.oci.image.index.v1+json',
				manifests: images.map((i) => ({
					...i.manifest,
					annotations: {
						'io.containerd.image.name': i.tag,
						'org.opencontainers.image.ref.name': i.tag.slice(i.tag.lastIndexOf(':') + 1)
					}
				}))
			})
		);
		await write(
			'images/manifest.json',
			JSON.stringify(
				images.map((i) => ({
					Config: blobPath(i.config),
					RepoTags: [i.tag],
					Layers: i.layers.map(blobPath)
				}))
			)
		);
	}
	await write('IMAGES', images.map((i) => `${i.tag}\n`).join(''));
	await write('NOT-INCLUDED', missing.map((m) => `${m}\n`).join(''));
	await write('load.sh', loader);
	// The last line counts the rest, and the rename means a full disk cannot leave half a list in place.
	await writeFile(
		inDir('SHA256SUMS.part'),
		[...sums]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([path, sum]) => `${sum}  ${path}\n`)
			.join('') + `# ${sums.size} files\n`
	);
	await rename(inDir('SHA256SUMS.part'), inDir('SHA256SUMS'));
	return missing;
}
