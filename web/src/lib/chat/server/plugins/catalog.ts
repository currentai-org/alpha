// Where the plugin catalog comes from: PLUGIN_CATALOG_URL when the operator names one, otherwise the
// starter catalog committed in config/plugin-catalog.json. A named catalog that can't be read is
// reported, never replaced by the starter, so the page can't show plugins the operator didn't choose. The
// address is the operator's own setting, so it may be on their network, like DATASETTE_MCP_URL; the
// servers a catalog lists may not (catalogFormat.ts).
import starter from "../../../../../config/plugin-catalog.json";
import { config } from "$lib/chat/server/config";
import { logger } from "$lib/chat/server/logger";
import type { FetchLike } from "$lib/chat/server/mcp/servers";
import { CatalogRefused, readCatalog, type PluginCatalog } from "./catalogFormat";

const TIMEOUT_MS = 8_000;
const MAX_BYTES = 2 * 1024 * 1024;
const CACHE_MS = 5 * 60_000;

export type CatalogResult = { ok: true; catalog: PluginCatalog } | { ok: false; error: string };

let cached: { url: string; at: number; catalog: PluginCatalog } | undefined;

async function readText(res: Response): Promise<string> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Counted as it arrives: a Content-Length can be absent or wrong.
	for await (const chunk of res.body ?? []) {
		size += chunk.length;
		if (size > MAX_BYTES) throw new CatalogRefused("This catalog is larger than 2 MB.");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** The catalog this deployment offers. Never throws: a failure comes back as words for the page. */
export async function loadCatalog(fetchFn: FetchLike = fetch, now = Date.now()): Promise<CatalogResult> {
	const url = config.PLUGIN_CATALOG_URL?.trim();
	try {
		if (!url) return { ok: true, catalog: readCatalog(starter) };
		if (cached?.url === url && now - cached.at < CACHE_MS) return { ok: true, catalog: cached.catalog };
		const res = await fetchFn(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (!res.ok) throw new Error(`answered ${res.status}`);
		const catalog = readCatalog(JSON.parse(await readText(res)));
		cached = { url, at: now, catalog };
		return { ok: true, catalog };
	} catch (err) {
		logger.warn({ leg: "plugins", err: err instanceof Error ? err.message : String(err) }, "[plugins] the catalog could not be loaded");
		return { ok: false, error: err instanceof CatalogRefused ? err.message : "The plugin catalog didn't load just now. Try again in a minute." };
	}
}
