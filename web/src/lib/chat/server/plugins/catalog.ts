// Where the plugin catalog comes from: PLUGIN_CATALOG_URL when the operator names one, otherwise the
// starter catalog committed in config/plugin-catalog.json. A named catalog that can't be read is
// reported, never replaced by the starter, so the page can't show plugins the operator didn't choose. The
// address is the operator's own setting, so it may be on their network, like DATASETTE_MCP_URL; the
// servers a catalog lists may not (catalogFormat.ts).
//
// A version 2 catalog keeps each plugin's description and icon in files beside its index. Both are read
// here and never by the browser, so opening Plugins tells the catalog's host nothing about the person.
import starter from "../../../../../config/plugin-catalog.json";
import { config } from "$lib/chat/server/config";
import { logger } from "$lib/chat/server/logger";
import type { FetchLike } from "$lib/chat/server/mcp/servers";
import { CatalogRefused, readCatalog, readDetail, type PluginCatalog, type PluginEntry, type PluginManifest } from "./catalogFormat";

const TIMEOUT_MS = 8_000;
const MB = 1024 * 1024;
/**
 * Each kind of file has its own limit: the whole index (1.0 MB for 1,334 plugins), one plugin's file with
 * all its skills' text (246 KB at the largest seen), one icon, and one licence (35 KB at the largest seen).
 */
const MAX_INDEX_BYTES = 8 * MB;
const MAX_DETAIL_BYTES = 2 * MB;
const MAX_ICON_BYTES = MB / 2;
const MAX_LICENSE_BYTES = MB / 4;
const CACHE_MS = 5 * 60_000;
const KEPT_BYTES = 32 * MB;

export type CatalogResult = { ok: true; catalog: PluginCatalog } | { ok: false; error: string };
export type PluginResult = { ok: true; entry: PluginEntry; manifest: PluginManifest } | { ok: false; error: string; entry?: PluginEntry };
export type PluginIcon = { bytes: Uint8Array<ArrayBuffer>; type: string };

/** A cache of the files read last, up to so many bytes in all. */
class Kept<T> {
	#items = new Map<string, { value: T; bytes: number }>();
	#bytes = 0;
	constructor(private max: number) {}
	get(key: string): T | undefined {
		return this.#items.get(key)?.value;
	}
	set(key: string, value: T, bytes: number): void {
		this.#drop(key);
		this.#items.set(key, { value, bytes });
		this.#bytes += bytes;
		for (const oldest of this.#items.keys()) {
			if (this.#bytes <= this.max) break;
			this.#drop(oldest);
		}
	}
	#drop(key: string): void {
		this.#bytes -= this.#items.get(key)?.bytes ?? 0;
		this.#items.delete(key);
	}
}
/** Said by a file's own address: it isn't there, so there is no use asking again. */
class NotThere extends Error {}

let cached: { url: string; at: number; catalog: PluginCatalog } | undefined;
let loading: { url: string; done: Promise<CatalogResult> } | undefined;
let starterCatalog: PluginCatalog | undefined;
/** By what their bytes are, so a new version of a file is never answered from an old one. */
const details = new Kept<PluginManifest>(KEPT_BYTES);
const icons = new Kept<PluginIcon | null>(KEPT_BYTES);

async function readBytes(fetchFn: FetchLike, url: string, accept: string, max: number): Promise<Uint8Array<ArrayBuffer>> {
	const res = await fetchFn(url, { headers: { accept }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
	if (res.status === 404 || res.status === 410) throw new NotThere(`answered ${res.status}`);
	if (!res.ok) throw new Error(`answered ${res.status}`);
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Counted as it arrives: a Content-Length can be absent or wrong.
	for await (const chunk of res.body ?? []) {
		size += chunk.length;
		if (size > max) throw new CatalogRefused(`This is larger than ${max / MB} MB.`);
		chunks.push(chunk);
	}
	return new Uint8Array(Buffer.concat(chunks));
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function fetchCatalog(url: string, fetchFn: FetchLike, now: number): Promise<CatalogResult> {
	try {
		const catalog = readCatalog(JSON.parse(new TextDecoder().decode(await readBytes(fetchFn, url, "application/json", MAX_INDEX_BYTES))));
		cached = { url, at: now, catalog };
		return { ok: true, catalog };
	} catch (err) {
		logger.warn({ leg: "plugins", err: reason(err) }, "[plugins] the catalog could not be loaded");
		// The one read before still stands: a plugin's own file is checked against it by hash either way.
		if (cached?.url === url) {
			cached.at = now;
			return { ok: true, catalog: cached.catalog };
		}
		return { ok: false, error: err instanceof CatalogRefused ? err.message : "The plugin catalog didn't load just now. Try again in a minute." };
	}
}

/** The catalog this deployment offers. Never throws: a failure comes back as words for the page. */
export async function loadCatalog(fetchFn: FetchLike = fetch, now = Date.now()): Promise<CatalogResult> {
	const url = config.PLUGIN_CATALOG_URL?.trim();
	if (!url) return { ok: true, catalog: (starterCatalog ??= readCatalog(starter)) };
	if (cached?.url === url && now - cached.at < CACHE_MS) return { ok: true, catalog: cached.catalog };
	// Everyone who arrives while it loads waits for the one request.
	if (loading?.url !== url) loading = { url, done: fetchCatalog(url, fetchFn, now).finally(() => (loading = undefined)) };
	return loading.done;
}

/** One plugin, with everything it would add, checked against what the index says it is. */
export async function loadPlugin(id: string, fetchFn: FetchLike = fetch): Promise<PluginResult> {
	const result = await loadCatalog(fetchFn);
	if (!result.ok) return result;
	const entry = result.catalog.plugins.get(id);
	if (!entry) return { ok: false, error: "The catalog no longer lists this plugin." };
	if (entry.detail.kind === "inline") return { ok: true, entry, manifest: entry.detail.manifest };
	const { path, sha256 } = entry.detail;
	const key = `${id} ${entry.listing.version} ${sha256}`;
	const kept = details.get(key);
	if (kept) return { ok: true, entry, manifest: kept };
	try {
		const url = new URL(path, config.PLUGIN_CATALOG_URL?.trim()).href;
		const bytes = await readBytes(fetchFn, url, "application/json", MAX_DETAIL_BYTES);
		const manifest = readDetail(bytes, entry.listing, sha256);
		details.set(key, manifest, bytes.length);
		return { ok: true, entry, manifest };
	} catch (err) {
		logger.warn({ leg: "plugins", plugin: id, err: reason(err) }, "[plugins] a plugin's file could not be used");
		return { ok: false, entry, error: err instanceof CatalogRefused ? err.message : "This plugin's details didn't load just now. Try again in a minute." };
	}
}

/** The text of a licence a plugin's credit names, at its path beside the catalog. Throws when it can't be read. */
export async function loadLicense(path: string, fetchFn: FetchLike = fetch): Promise<string> {
	const url = new URL(path, config.PLUGIN_CATALOG_URL?.trim()).href;
	return new TextDecoder().decode(await readBytes(fetchFn, url, "text/plain", MAX_LICENSE_BYTES));
}

/** What an image is by its first bytes. A file that is none of these is not served, whatever it is called. */
function imageType(bytes: Uint8Array): string | null {
	const head = Buffer.from(bytes.subarray(0, 256)).toString("latin1");
	if (head.startsWith("\x89PNG\r\n")) return "image/png";
	if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
	if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
	if (/^(\xef\xbb\xbf)?\s*(<\?xml[^>]*>\s*)?(<!--[^]*?-->\s*)?<svg[\s>]/.test(head)) return "image/svg+xml";
	return null;
}

/** A plugin's icon, or null when it has none that can be shown; the page then draws its letter. */
export async function loadIcon(id: string, fetchFn: FetchLike = fetch): Promise<PluginIcon | null> {
	const result = await loadCatalog(fetchFn);
	const entry = result.ok ? result.catalog.plugins.get(id) : undefined;
	if (!entry?.icon) return null;
	const url = new URL(entry.icon, config.PLUGIN_CATALOG_URL?.trim()).href;
	const key = `${url} ${entry.listing.version}`;
	const kept = icons.get(key);
	if (kept !== undefined) return kept;
	try {
		const bytes = await readBytes(fetchFn, url, "image/*", MAX_ICON_BYTES);
		const type = imageType(bytes);
		const icon = type ? { bytes, type } : null;
		icons.set(key, icon, bytes.length);
		return icon;
	} catch (err) {
		logger.warn({ leg: "plugins", plugin: id, err: reason(err) }, "[plugins] a plugin's icon could not be loaded");
		if (err instanceof NotThere || err instanceof CatalogRefused) icons.set(key, null, 0);
		return null;
	}
}
