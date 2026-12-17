// The operator's list of MCP servers, kept in the database so /admin can change it while the app runs.
//
// It is one row of the config table holding the list in MCP_SERVERS's own JSON shape, so servers.ts parses a
// stored entry exactly as it parses an env one. A database with no row yet is seeded from MCP_SERVERS on the
// first read; from then on the row decides and MCP_SERVERS is not read again, so removing every server in
// /admin leaves an empty list rather than bringing the env's back.
//
// /admin adds a server by name and URL, with no headers. A header names the env var that holds its value, so a
// header set from the admin area could point any server at any of the deployment's secrets; a server that needs
// one is added through MCP_SERVERS on a fresh database. Entries seeded from MCP_SERVERS keep their headers and pins.
import { collections } from "$lib/chat/server/database";
import { config } from "$lib/chat/server/config";
import { logger } from "$lib/chat/server/logger";

/** One server as MCP_SERVERS spells it. Validated by servers.ts's parseMcpServers on every read. */
export type OperatorServerEntry = {
	name: string;
	url: string;
	headers?: Record<string, string>;
	pins?: Record<string, string>;
	guests?: boolean;
	/** Added in /admin: reached only at a public address (servers.ts). */
	admin?: boolean;
};

export type OperatorServerList = {
	servers: OperatorServerEntry[];
	/** Who last changed the list: an admin's email, or "MCP_SERVERS" for the seed. */
	editedBy: string;
	editedAt: string;
};

const KEY = "OPERATOR_MCP_SERVERS";
/** How long one instance reuses a read. The instance that saves sees its own change on the next turn. */
const TTL_MS = 5_000;

type Row = { key: string } & Partial<OperatorServerList>;
// The config collection is typed to env keys; this row is ours, so a narrow structural cast, as tuning.ts does.
type RowStore = {
	findOne(filter: { key: string }): Promise<Row | null>;
	updateOne(
		filter: { key: string; editedAt?: string },
		update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> },
		opts: { upsert: boolean }
	): Promise<{ matchedCount: number }>;
};
function store(): RowStore {
	return collections.config as unknown as RowStore;
}

let cache: { at: number; value: OperatorServerList } | null = null;

/** Thrown by a write when someone else changed the list since this admin loaded it. */
export class OperatorListConflictError extends Error {
	constructor() {
		super("The server list changed since you loaded this page. Reload it and try again.");
		this.name = "OperatorListConflictError";
	}
}

/** MCP_SERVERS's list, for the seed. Unset is an empty list; text that is not a JSON list seeds nothing, so a
 *  fixed MCP_SERVERS still seeds the next read. */
function envSeed(): OperatorServerEntry[] | null {
	const raw = (Reflect.get(config, "MCP_SERVERS") as string | undefined)?.trim();
	if (!raw) return [];
	try {
		const list: unknown = JSON.parse(raw);
		if (Array.isArray(list)) return list as OperatorServerEntry[];
	} catch {
		// Logged below, without the text: an entry can name a header's env var.
	}
	logger.error({ leg: "mcp-servers" }, "[mcp-servers] MCP_SERVERS is not a JSON list, so it seeds no servers");
	return null;
}

function fromRow(row: Row): OperatorServerList {
	return {
		servers: Array.isArray(row.servers) ? row.servers : [],
		editedBy: typeof row.editedBy === "string" ? row.editedBy : "",
		editedAt: typeof row.editedAt === "string" ? row.editedAt : "",
	};
}

/** The stored list, seeding it from MCP_SERVERS when the database has none. */
export async function readOperatorServerList(): Promise<OperatorServerList> {
	if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
	const row = await store().findOne({ key: KEY });
	let value: OperatorServerList;
	if (row) {
		value = fromRow(row);
	} else {
		const seed = envSeed();
		if (!seed) return { servers: [], editedBy: "", editedAt: "" };
		const seeded = { servers: seed, editedBy: "MCP_SERVERS", editedAt: new Date().toISOString() };
		// Insert only if still absent: another instance seeding at the same moment wins, and is read back.
		await store().updateOne({ key: KEY }, { $setOnInsert: seeded }, { upsert: true });
		value = fromRow((await store().findOne({ key: KEY })) ?? { key: KEY, ...seeded });
		logger.info({ leg: "mcp-servers", count: value.servers.length }, "[mcp-servers] seeded the operator's server list from MCP_SERVERS");
	}
	cache = { at: Date.now(), value };
	return value;
}

/** Replaces the list, if it is still the one the admin loaded (`expectedEditedAt`). */
async function writeList(servers: OperatorServerEntry[], editedBy: string, expectedEditedAt: string): Promise<OperatorServerList> {
	// Always later than the version it replaces, even within one millisecond, so the next writer's check sees it.
	const at = Math.max(Date.now(), (Date.parse(expectedEditedAt) || 0) + 1);
	const next = { servers, editedBy, editedAt: new Date(at).toISOString() };
	if (!expectedEditedAt) {
		// No row when the page loaded (an MCP_SERVERS that seeded nothing): insert only if one is still absent.
		await store().updateOne({ key: KEY }, { $setOnInsert: next }, { upsert: true });
		const row = await store().findOne({ key: KEY });
		if (row?.editedAt !== next.editedAt) {
			cache = null;
			throw new OperatorListConflictError();
		}
		cache = { at: Date.now(), value: next };
		return next;
	}
	const res = await store().updateOne({ key: KEY, editedAt: expectedEditedAt }, { $set: next }, { upsert: false });
	if (res.matchedCount === 0) {
		cache = null;
		throw new OperatorListConflictError();
	}
	cache = { at: Date.now(), value: next };
	return next;
}

/** Adds one server by name and URL. The caller has validated both. */
export async function addOperatorServer(
	entry: { name: string; url: string; guests: boolean },
	editedBy: string,
	expectedEditedAt: string
): Promise<OperatorServerList> {
	cache = null;
	const current = await readOperatorServerList();
	const added: OperatorServerEntry = {
		name: entry.name,
		url: entry.url,
		...(entry.guests ? { guests: true } : {}),
		admin: true,
	};
	return writeList([...current.servers, added], editedBy, expectedEditedAt);
}

/** Removes the server named `name`. Returns null when the list has no such server. */
export async function removeOperatorServer(
	name: string,
	editedBy: string,
	expectedEditedAt: string
): Promise<OperatorServerList | null> {
	cache = null;
	const current = await readOperatorServerList();
	const kept = current.servers.filter((s) => s?.name !== name);
	if (kept.length === current.servers.length) return null;
	return writeList(kept, editedBy, expectedEditedAt);
}

export function bustOperatorServerListCache(): void {
	cache = null;
}
