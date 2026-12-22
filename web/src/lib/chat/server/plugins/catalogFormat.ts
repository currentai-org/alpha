// Reads a plugin catalog, schema version 1: one static JSON file listing plugins, each a set of skills
// and MCP servers with the permissions it asks for. The same file is read by other AI clients, so
// nothing here is Alpha's own dialect: a field this reader doesn't know is ignored, a plugin it can't
// accept is skipped with the reason and the rest still load, and a catalog of another schema version is
// refused whole. A plugin carries no code; it can only add what Settings → Skills and Settings →
// Connectors already let a person add by hand.
import { createHash } from "node:crypto";
import { z } from "zod";
import { isValidUrlStrict } from "$lib/chat/server/urlSafety";
import { NAME_RE } from "$lib/chat/server/mcp/servers";
import { MAX_SKILL_DESCRIPTION_CHARS, MAX_SKILL_NAME_CHARS } from "$lib/chat/shared/skillBundle";

export const CATALOG_SCHEMA_VERSION = 1;
const MAX_PLUGINS = 500;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const line = (max: number) => z.string().trim().min(1).max(max);
// A link on the page, so https only: never javascript: or data:.
const httpsLink = z.string().refine((u) => URL.parse(u)?.protocol === "https:", "must be an https address");

const permission = z.discriminatedUnion("id", [
	z.object({ id: z.literal("instructions"), reason: line(300) }),
	z.object({ id: z.literal("account"), reason: line(300) }),
	z.object({ id: z.literal("network"), reason: line(300), hosts: z.array(line(253)).min(1).max(20) }),
]);

const skill = z.object({
	name: line(MAX_SKILL_NAME_CHARS).regex(SLUG, "must be lowercase words joined by hyphens"),
	description: line(MAX_SKILL_DESCRIPTION_CHARS),
	instructions: line(20_000),
});

const mcpServer = z.object({
	name: z.string().regex(NAME_RE, "must be lowercase letters, digits and hyphens, at most 24"),
	displayName: line(80),
	transport: z.literal("streamable-http"),
	// The rule a server added by hand meets: https, and no private or loopback address.
	url: z.string().refine(isValidUrlStrict, "must be a public https address"),
	auth: z.enum(["oauth", "none"]),
});

const plugin = z
	.object({
		id: line(64).regex(SLUG, "must be lowercase words joined by hyphens"),
		version: line(40),
		displayName: line(80),
		description: line(500),
		publisher: z.object({ name: line(80), url: httpsLink.optional() }),
		license: line(80).optional(),
		categories: z.array(line(40)).max(10).default([]),
		permissions: z.array(permission).max(10),
		skills: z.array(skill).max(20).default([]),
		mcpServers: z.array(mcpServer).max(5).default([]),
	})
	.superRefine((p, ctx) => {
		const hosts = new Set(p.permissions.flatMap((x) => (x.id === "network" ? x.hosts.map((h) => h.toLowerCase()) : [])));
		for (const s of p.mcpServers) {
			const host = URL.parse(s.url)?.host;
			if (host && !hosts.has(host)) ctx.addIssue({ code: "custom", path: ["mcpServers"], message: `connects to ${host}, which its network permission does not list` });
		}
		if (!p.skills.length && !p.mcpServers.length) ctx.addIssue({ code: "custom", message: "adds no skill and no server" });
		for (const [what, names] of [["skills", p.skills.map((s) => s.name)], ["mcpServers", p.mcpServers.map((s) => s.name)]] as const)
			if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", path: [what], message: "uses one name twice" });
	});

const envelope = z.object({
	schemaVersion: z.literal(CATALOG_SCHEMA_VERSION),
	name: line(64),
	displayName: line(80),
	description: line(500).optional(),
	plugins: z.array(z.unknown()).max(MAX_PLUGINS),
});

export type PluginManifest = z.infer<typeof plugin>;
/** A plugin left out of the catalog, and why, in words the Plugins page shows as they are. */
export type SkippedPlugin = { id: string; reason: string };
export type PluginCatalog = {
	name: string;
	displayName: string;
	description?: string;
	plugins: PluginManifest[];
	skipped: SkippedPlugin[];
};

/** Why a whole catalog was refused, in words the Plugins page shows as they are. */
export class CatalogRefused extends Error {}

function firstIssue(error: z.ZodError): string {
	const issue = error.issues[0];
	const where = issue.path.join(".");
	return where ? `${where}: ${issue.message}` : issue.message;
}

/** The catalog in this parsed JSON. Throws CatalogRefused when none of it can be used. */
export function readCatalog(json: unknown): PluginCatalog {
	const version = json && typeof json === "object" ? (json as { schemaVersion?: unknown }).schemaVersion : undefined;
	if (version !== CATALOG_SCHEMA_VERSION)
		throw new CatalogRefused(`This catalog uses format version ${JSON.stringify(version) ?? "none"}, and this Alpha reads version ${CATALOG_SCHEMA_VERSION}.`);
	const parsed = envelope.safeParse(json);
	if (!parsed.success) throw new CatalogRefused(`This catalog can't be read (${firstIssue(parsed.error)}).`);
	const plugins: PluginManifest[] = [];
	const skipped: SkippedPlugin[] = [];
	const seen = new Set<string>();
	parsed.data.plugins.forEach((raw, i) => {
		const given = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : undefined;
		const id = typeof given === "string" && given.trim() ? given.trim().slice(0, 64) : `entry ${i + 1}`;
		const read = plugin.safeParse(raw);
		if (!read.success) skipped.push({ id, reason: firstIssue(read.error) });
		else if (seen.has(read.data.id)) skipped.push({ id, reason: "another plugin in this catalog has the same id" });
		else {
			seen.add(read.data.id);
			plugins.push(read.data);
		}
	});
	return { name: parsed.data.name, displayName: parsed.data.displayName, description: parsed.data.description, plugins, skipped };
}

/**
 * A digest of everything a plugin would add. The permission review carries it and install checks it, so
 * a catalog that changed in between is reviewed again rather than installed as something else.
 */
export function manifestDigest(manifest: PluginManifest): string {
	return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}
