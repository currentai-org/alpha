// Reads a plugin catalog. Version 1 is one JSON file holding every plugin whole. Version 2 is a light
// index, for thousands of plugins, with one detail file per plugin that is read when the plugin is
// opened. Other AI clients read the same files, so nothing here is Alpha's own dialect: a field this
// reader doesn't know is ignored, a plugin it can't accept is skipped with the reason and the rest still
// load, and a catalog of another version is refused whole. A plugin carries no code; it can only add
// what Settings → Skills and Settings → Connectors already let a person add by hand.
import { createHash } from "node:crypto";
import { z } from "zod";
import { isValidUrlStrict } from "$lib/chat/server/urlSafety";
import { NAME_RE } from "$lib/chat/server/mcp/servers";
import { MAX_SKILL_DESCRIPTION_CHARS, MAX_SKILL_NAME_CHARS } from "$lib/chat/shared/skillBundle";
import { promptName } from "$lib/chat/shared/promptSkill";
import type { PluginCategory, PluginListing, PluginSection } from "$lib/chat/plugins/listing";

/** Several times the largest catalog there is (1,334 plugins), and still a firm end. */
const MAX_PLUGINS = 5_000;
/** An MCP server's name here is the prefix of its tools' names (mcp/servers.ts NAME_RE). */
export const MAX_SERVER_NAME_CHARS = 24;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A version 2 id: the contract sets no form, so what the marketplaces it is built from use. */
const ID = /^[a-z0-9][a-z0-9._-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;

const line = (max: number) => z.string().trim().min(1).max(max);
// A link on the page, so https only: never javascript: or data:.
const isHttps = (u: string) => URL.parse(u)?.protocol === "https:";
const httpsLink = z.string().refine(isHttps, "must be an https address");
/** A link that is left out, rather than the plugin with it, when it can't be shown. */
const optionalLink = z
	.unknown()
	.optional()
	.transform((u) => (typeof u === "string" && isHttps(u) ? u : null));

/** A file beside the index: relative, and inside its folder. */
const isBeside = (p: string) => /^[\w@][\w@./+-]*$/.test(p) && !p.split("/").some((part) => part === "" || part === "." || part === "..");
const beside = z.string().max(300).refine(isBeside, "must be a path beside the catalog");

const MAX_KEYWORDS = 12;
/** One to three words of plain lowercase text, 2 to 40 characters, with something in it to search for. */
const isKeyword = (k: unknown): k is string =>
	typeof k === "string" && k.length >= 2 && k.length <= 40 && k === k.toLowerCase() && /^\S+( \S+){0,2}$/.test(k) && !/\p{C}/u.test(k) && /[\p{L}\p{N}]/u.test(k);
/** Words that only help a search, so one that breaks the rules is ignored and never costs the plugin. */
const keywords = z
	.unknown()
	.optional()
	.transform((raw) => {
		const usable = Array.isArray(raw) ? [...new Set(raw.filter(isKeyword))].slice(0, MAX_KEYWORDS) : [];
		return usable.length ? usable : undefined;
	});

const permission = z.discriminatedUnion("id", [
	z.object({ id: z.literal("instructions"), reason: line(300) }),
	z.object({ id: z.literal("account"), reason: line(300) }),
	z.object({ id: z.literal("network"), reason: line(300), hosts: z.array(line(253)).min(1).max(50) }),
]);

// The rule a server added by hand meets: https, and no private or loopback address.
const serverUrl = z.string().refine(isValidUrlStrict, "must be a public https address");

const skillV1 = z.object({
	name: line(MAX_SKILL_NAME_CHARS).regex(SLUG, "must be lowercase words joined by hyphens"),
	description: line(MAX_SKILL_DESCRIPTION_CHARS),
	instructions: line(20_000),
});
const serverV1 = z.object({
	name: z.string().regex(NAME_RE, "must be lowercase letters, digits and hyphens, at most 24"),
	displayName: line(80),
	transport: z.literal("streamable-http"),
	url: serverUrl,
	auth: z.enum(["oauth", "none"]),
});

// Version 2 is built from other marketplaces, whose names follow their own rules: a skill's becomes the
// word a person can type after a slash, and a server's the short prefix its tools take here.
const skillV2 = z.object({
	name: line(200).transform(promptName).pipe(line(MAX_SKILL_NAME_CHARS)),
	description: line(5_000).transform((d) => (d.length > MAX_SKILL_DESCRIPTION_CHARS ? `${d.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1)}…` : d)),
	instructions: line(250_000),
});
const serverV2 = z.object({
	name: line(200).transform(serverName).pipe(z.string().regex(NAME_RE, "has no letters or digits to name its tools with")),
	displayName: line(120),
	transport: z.literal("streamable-http"),
	url: serverUrl,
	auth: z.enum(["oauth", "none", "bearer", "unknown"]),
});

/** A server's name as Alpha can use it: lowercase letters, digits and hyphens, starting with a letter. */
export function serverName(name: string): string {
	return promptName(name).replace(/^[^a-z]+/, "").slice(0, MAX_SERVER_NAME_CHARS).replace(/-+$/, "");
}

/**
 * Credit to whoever wrote a skill's text. Its licence can require this, so a plugin whose credit can't be
 * read is refused rather than offered without it; only a link that can't be shown is left out.
 */
const attributionV2 = z.object({ text: line(2_000), sourceUrl: optionalLink, licenseFiles: z.array(beside).max(20).default([]) });

export type PluginServer = z.infer<typeof serverV2>;
/** `licenses` is what the files said when the plugin was installed, kept with it (plugins.ts). */
export type PluginAttribution = { text: string; sourceUrl: string | null; licenseFiles: string[]; licenses?: string[] };
export type PluginManifest = {
	id: string;
	version: string;
	displayName: string;
	description: string;
	longDescription?: string;
	publisher: { name: string; url?: string | null };
	license?: string | null;
	categories: string[];
	permissions: z.infer<typeof permission>[];
	skills: { name: string; description: string; instructions: string }[];
	mcpServers: PluginServer[];
	attribution?: PluginAttribution;
};

function checkWhole(p: Pick<PluginManifest, "permissions" | "skills" | "mcpServers">, ctx: z.RefinementCtx): void {
	const hosts = new Set(p.permissions.flatMap((x) => (x.id === "network" ? x.hosts.map((h) => h.toLowerCase()) : [])));
	for (const s of p.mcpServers) {
		const host = URL.parse(s.url)?.host;
		if (host && !hosts.has(host)) ctx.addIssue({ code: "custom", path: ["mcpServers"], message: `connects to ${host}, which its network permission does not list` });
	}
	if (!p.skills.length && !p.mcpServers.length) ctx.addIssue({ code: "custom", message: "adds no skill and no server" });
	for (const [what, names] of [["skills", p.skills.map((s) => s.name)], ["mcpServers", p.mcpServers.map((s) => s.name)]] as const)
		if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", path: [what], message: "uses one name twice" });
}

const pluginV1 = z
	.object({
		id: line(64).regex(SLUG, "must be lowercase words joined by hyphens"),
		version: line(40),
		displayName: line(80),
		description: line(500),
		publisher: z.object({ name: line(80), url: httpsLink.optional() }),
		license: line(80).optional(),
		categories: z.array(line(40)).max(10).default([]),
		permissions: z.array(permission).max(10),
		skills: z.array(skillV1).max(20).default([]),
		mcpServers: z.array(serverV1).max(5).default([]),
	})
	.superRefine(checkWhole);

const publisherV2 = z.object({ name: line(120), url: optionalLink });
const pluginV2 = z
	.object({
		id: line(128).regex(ID, "must be lowercase letters, digits, dots, hyphens and underscores"),
		version: line(80),
		displayName: line(120),
		description: line(1_000),
		longDescription: z.string().trim().max(20_000).optional().catch(undefined),
		publisher: publisherV2,
		license: line(120).nullish(),
		categories: z.array(line(64)).max(20).default([]),
		permissions: z.array(permission).max(20),
		skills: z.array(skillV2).max(200).default([]),
		mcpServers: z.array(serverV2).max(50).default([]),
		attribution: attributionV2.nullish().transform((a) => a ?? undefined),
	})
	.superRefine(checkWhole);

const listingV2 = z.object({
	id: line(128).regex(ID, "must be lowercase letters, digits, dots, hyphens and underscores"),
	version: line(80),
	displayName: line(120),
	description: line(1_000),
	publisher: publisherV2,
	license: line(120).nullish(),
	categories: z.array(line(64)).max(20).default([]),
	// Only looks: a bad one falls back to the letter tile.
	icon: beside.nullable().catch(null),
	provides: z.array(z.enum(["skills", "connectors"])).min(1).max(2),
	source: z.object({ marketplace: line(64), url: optionalLink, repo: line(200).nullish(), commit: line(80).nullish() }),
	compatibility: z.enum(["full", "partial"]),
	compatibilityNotes: z.array(line(500)).max(20).default([]),
	// Newer than the format itself: a catalog without it, or with a word this reader doesn't know, says nothing.
	signIn: z.enum(["ready", "likely-blocked", "unverified"]).optional().catch(undefined),
	signInNote: line(300).nullish().catch(null),
	keywords,
	detail: beside,
	detailSha256: z.string().toLowerCase().regex(SHA256, "must be a SHA-256 in hex"),
});

const heading = { name: line(64), displayName: line(80), description: line(500).optional() };
const envelopeV1 = z.object({ ...heading, plugins: z.array(z.unknown()).max(MAX_PLUGINS) });
const envelopeV2 = z.object({ ...heading, categories: z.array(z.unknown()).max(200).default([]), sections: z.array(z.unknown()).max(100).default([]), plugins: z.array(z.unknown()).max(MAX_PLUGINS) });
const categoryV2 = z.object({ id: line(64), title: line(80) });
const sectionV2 = z.object({ id: line(64), title: line(80), subtitle: line(300).nullish(), style: z.enum(["hero", "shelf"]).catch("shelf"), pluginIds: z.array(z.string()).max(500) });

/** A plugin left out of the catalog, and why, in words the Plugins page shows as they are. */
export type SkippedPlugin = { id: string; reason: string };
/** Where a plugin's whole description is: in the catalog itself (version 1), or in a file beside it. */
export type DetailRef = { kind: "inline"; manifest: PluginManifest } | { kind: "file"; path: string; sha256: string };
export type PluginEntry = { listing: PluginListing; detail: DetailRef; icon: string | null };
export type PluginCatalog = {
	name: string;
	displayName: string;
	description: string | null;
	categories: PluginCategory[];
	sections: PluginSection[];
	/** By id, in the catalog's own order. */
	plugins: Map<string, PluginEntry>;
	skipped: SkippedPlugin[];
};

/** Why a whole catalog, or one plugin's file, was refused, in words the Plugins page shows as they are. */
export class CatalogRefused extends Error {}

function firstIssue(error: z.ZodError): string {
	const issue = error.issues[0];
	const where = issue.path.join(".");
	return where ? `${where}: ${issue.message}` : issue.message;
}

function given(raw: unknown, i: number): string {
	const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : undefined;
	return typeof id === "string" && id.trim() ? id.trim().slice(0, 128) : `entry ${i + 1}`;
}

/** Reads each entry on its own, so one bad plugin costs only itself. */
function readEntries(raws: readonly unknown[], read: (raw: unknown) => { ok: true; entry: PluginEntry } | { ok: false; reason: string }) {
	const plugins = new Map<string, PluginEntry>();
	const skipped: SkippedPlugin[] = [];
	raws.forEach((raw, i) => {
		const got = read(raw);
		if (!got.ok) skipped.push({ id: given(raw, i), reason: got.reason });
		else if (plugins.has(got.entry.listing.id)) skipped.push({ id: got.entry.listing.id, reason: "another plugin in this catalog has the same id" });
		else plugins.set(got.entry.listing.id, got.entry);
	});
	return { plugins, skipped };
}

/** A plugin's index row, made from its whole manifest: for version 1, and for one the catalog dropped. */
export function listingOf(m: PluginManifest): PluginListing {
	return {
		id: m.id,
		version: m.version,
		displayName: m.displayName,
		description: m.description,
		publisher: { name: m.publisher.name, url: m.publisher.url ?? null },
		license: m.license ?? null,
		categories: m.categories,
		icon: false,
		provides: [...(m.skills.length ? (["skills"] as const) : []), ...(m.mcpServers.length ? (["connectors"] as const) : [])],
		source: null,
		compatibility: "full",
		compatibilityNotes: [],
		signIn: null,
		featured: false,
	};
}

function readV1(json: unknown): PluginCatalog {
	const parsed = envelopeV1.safeParse(json);
	if (!parsed.success) throw new CatalogRefused(`This catalog can't be read (${firstIssue(parsed.error)}).`);
	// Version 1 names its categories in words; the word is the title and its slug the id.
	const titles = new Map<string, string>();
	const { plugins, skipped } = readEntries(parsed.data.plugins, (raw) => {
		const read = pluginV1.safeParse(raw);
		if (!read.success) return { ok: false, reason: firstIssue(read.error) };
		const categories = read.data.categories.map((title) => {
			const id = promptName(title) || title;
			if (!titles.has(id)) titles.set(id, title);
			return id;
		});
		const manifest: PluginManifest = { ...read.data, categories };
		return { ok: true, entry: { listing: listingOf(manifest), detail: { kind: "inline", manifest }, icon: null } };
	});
	const { name, displayName, description } = parsed.data;
	return { name, displayName, description: description ?? null, categories: [...titles].map(([id, title]) => ({ id, title })), sections: [], plugins, skipped };
}

function readV2(json: unknown): PluginCatalog {
	const parsed = envelopeV2.safeParse(json);
	if (!parsed.success) throw new CatalogRefused(`This catalog can't be read (${firstIssue(parsed.error)}).`);
	const { plugins, skipped } = readEntries(parsed.data.plugins, (raw) => {
		const read = listingV2.safeParse(raw);
		if (!read.success) return { ok: false, reason: firstIssue(read.error) };
		const { detail, detailSha256, icon, source, license, signIn, signInNote, ...rest } = read.data;
		const listing: PluginListing = {
			...rest,
			license: license ?? null,
			signIn: signIn ? { state: signIn, note: signInNote ?? null } : null,
			icon: icon !== null,
			featured: false,
			source: { marketplace: source.marketplace, url: source.url, repo: source.repo ?? null, commit: source.commit ?? null },
		};
		return { ok: true, entry: { listing, detail: { kind: "file", path: detail, sha256: detailSha256 }, icon } };
	});
	// A shelf or a category that can't be read is only a missing shelf: every plugin is still found.
	const used = new Set([...plugins.values()].flatMap((p) => p.listing.categories));
	const categories = parsed.data.categories.flatMap((c) => categoryV2.safeParse(c).data ?? []).filter((c) => used.has(c.id));
	const sections = parsed.data.sections.flatMap((raw) => {
		const s = sectionV2.safeParse(raw).data;
		const pluginIds = [...new Set(s?.pluginIds.filter((id) => plugins.has(id)))];
		return s && pluginIds.length ? [{ id: s.id, title: s.title, subtitle: s.subtitle ?? null, style: s.style, pluginIds }] : [];
	});
	for (const id of sections.flatMap((s) => s.pluginIds)) plugins.get(id)!.listing.featured = true;
	const { name, displayName, description } = parsed.data;
	return { name, displayName, description: description ?? null, categories, sections, plugins, skipped };
}

/** The catalog in this parsed JSON. Throws CatalogRefused when none of it can be used. */
export function readCatalog(json: unknown): PluginCatalog {
	const version = json && typeof json === "object" ? (json as { schemaVersion?: unknown }).schemaVersion : undefined;
	if (version === 1) return readV1(json);
	if (version === 2) return readV2(json);
	throw new CatalogRefused(`This catalog uses format version ${JSON.stringify(version) ?? "none"}, and this Alpha reads versions 1 and 2.`);
}

/**
 * The plugin in a detail file, once it is shown to be the one the index lists: the exact bytes the index
 * names by hash, for the same id and version. Throws CatalogRefused otherwise, so a file swapped after
 * the index was made is never offered for install.
 */
export function readDetail(bytes: Uint8Array, listing: PluginListing, sha256: string): PluginManifest {
	if (createHash("sha256").update(bytes).digest("hex") !== sha256)
		throw new CatalogRefused("This plugin's file isn't the one its catalog lists, so it can't be installed.");
	let json: unknown;
	try {
		json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new CatalogRefused("This plugin's file can't be read.");
	}
	const file = z.object({ schemaVersion: z.literal(2), plugin: z.unknown() }).safeParse(json);
	if (!file.success) throw new CatalogRefused("This plugin's file isn't in a format this Alpha reads.");
	const read = pluginV2.safeParse(file.data.plugin);
	if (!read.success) throw new CatalogRefused(`This plugin can't be installed here (${firstIssue(read.error)}).`);
	if (read.data.id !== listing.id || read.data.version !== listing.version)
		throw new CatalogRefused("This plugin's file is for another plugin or version than its catalog lists, so it can't be installed.");
	return read.data;
}

/**
 * A digest of everything a plugin would add. The permission review carries it and install checks it, so
 * a catalog that changed in between is reviewed again rather than installed as something else.
 */
export function manifestDigest(manifest: PluginManifest): string {
	return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}
