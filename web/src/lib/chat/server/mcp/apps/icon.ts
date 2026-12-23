// A plugin's icon for its pill. MCP lets a server name icons for itself and for each tool, by address. The
// page is never given an address: loading one would tell whoever runs it when each person opens a chat. The
// picture itself is passed on, read here without the person's credentials and only from the plugin's own origin.
import { logger } from "$lib/chat/server/logger";
import type { McpServerConfig } from "../servers";

/** What an <img> shows as a still picture. An SVG drawn by an <img> runs no script and loads nothing. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);
const MAX_BYTES = 32 * 1024;
const FETCH_TIMEOUT_MS = 3_000;
const TTL_MS = 60 * 60_000;
/** A failed read is tried again sooner. */
const MISS_TTL_MS = 5 * 60_000;
const MAX_CACHED = 500;

const DATA_IMAGE = /^data:([a-z]+\/[a-z0-9.+-]+)(?:;charset=[a-z0-9-]+)?(;base64)?,/i;

/** The first icon in a server's list that could be shown: a small image given inline, or an address to read. */
export function pickIcon(icons: unknown): string | undefined {
	if (!Array.isArray(icons)) return undefined;
	for (const icon of icons) {
		const src = (icon as { src?: unknown } | null)?.src;
		if (typeof src !== "string") continue;
		if (/^https?:\/\//i.test(src)) return src;
		const type = DATA_IMAGE.exec(src)?.[1]?.toLowerCase();
		if (type && IMAGE_TYPES.has(type) && src.length <= MAX_BYTES * 2) return src;
	}
	return undefined;
}

const cache = new Map<string, { until: number; image: Promise<string | undefined> }>();

/** Test seam: forget every icon read. */
export function resetIconCache(): void {
	cache.clear();
}

/** `src` as an inline image, or undefined, and then the pill has a plain mark. Never throws. */
export async function inlineIcon(
	server: Pick<McpServerConfig, "name" | "origin" | "fetch">,
	src: string | undefined,
	now: () => number = Date.now
): Promise<string | undefined> {
	if (!src || src.startsWith("data:")) return src;
	if (!URL.canParse(src) || new URL(src).origin !== server.origin) return undefined;
	const key = `${server.name}|${src}`;
	const hit = cache.get(key);
	if (hit && hit.until > now()) return hit.image;
	if (cache.size >= MAX_CACHED) cache.clear();
	const entry = { until: now() + TTL_MS, image: read(server, src) };
	cache.set(key, entry);
	const image = await entry.image;
	if (!image) entry.until = now() + MISS_TTL_MS;
	return image;
}

async function read(server: Pick<McpServerConfig, "name" | "fetch">, src: string): Promise<string | undefined> {
	try {
		const res = await server.fetch(src, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
		if (!res.ok || !res.body || !IMAGE_TYPES.has(type)) {
			await res.body?.cancel();
			return undefined;
		}
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
			size += chunk.byteLength;
			// Leaving the loop ends the download, so a server cannot make us read more than this.
			if (size > MAX_BYTES) return undefined;
			chunks.push(chunk);
		}
		return `data:${type};base64,${Buffer.concat(chunks).toString("base64")}`;
	} catch (e) {
		logger.info({ leg: "mcp-apps", server: server.name, err: String(e) }, "[mcp-apps] could not read a plugin's icon");
		return undefined;
	}
}
