// The operator's MCP server list lives in the database: MCP_SERVERS fills it on a fresh database, and from
// then on the stored list decides, so /admin's changes hold and a later MCP_SERVERS edit does not undo them.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const cfg = vi.hoisted(() => ({ MCP_SERVERS: undefined as string | undefined }));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));

// The config table as the doc store treats it: one doc per key, $setOnInsert only on insert, and a filter on
// a doc field (editedAt) that must match for an update to land.
const rows = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock("$lib/chat/server/database", () => ({
	collections: {
		config: {
			findOne: async ({ key }: { key: string }) => (rows.has(key) ? { key, ...rows.get(key) } : null),
			updateOne: async (
				filter: Record<string, unknown>,
				update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> },
				opts: { upsert: boolean }
			) => {
				const key = filter.key as string;
				const row = rows.get(key);
				if (row) {
					const matches = Object.entries(filter).every(([k, v]) => k === "key" || row[k] === v);
					if (!matches) return { matchedCount: 0 };
					rows.set(key, { ...row, ...update.$set });
					return { matchedCount: 1 };
				}
				if (!opts.upsert) return { matchedCount: 0 };
				rows.set(key, { ...update.$set, ...update.$setOnInsert });
				return { matchedCount: 0 };
			},
		},
	},
}));

const list = await import("./operatorServerList");
const { configuredMcpServers } = await import("./servers");

const NOTES = { name: "notes", url: "https://notes.example.com/mcp", headers: { Authorization: "NOTES_TOKEN" } };

beforeEach(() => {
	rows.clear();
	list.bustOperatorServerListCache();
	cfg.MCP_SERVERS = undefined;
});

describe("the operator's MCP server list", () => {
	it("is seeded from MCP_SERVERS on a fresh database, headers and all", async () => {
		cfg.MCP_SERVERS = JSON.stringify([NOTES]);
		const read = await list.readOperatorServerList();
		expect(read.servers).toEqual([NOTES]);
		expect(read.editedBy).toBe("MCP_SERVERS");
		expect(rows.get("OPERATOR_MCP_SERVERS")?.servers).toEqual([NOTES]);
	});

	it("is decided by the stored list after the seed: a later MCP_SERVERS change is not read", async () => {
		cfg.MCP_SERVERS = JSON.stringify([NOTES]);
		await list.readOperatorServerList();
		cfg.MCP_SERVERS = JSON.stringify([{ name: "other", url: "https://other.example.com/mcp" }]);
		list.bustOperatorServerListCache();
		expect((await list.readOperatorServerList()).servers.map((s) => s.name)).toEqual(["notes"]);
	});

	it("stays empty once an admin removes every server, rather than taking MCP_SERVERS's back", async () => {
		cfg.MCP_SERVERS = JSON.stringify([NOTES]);
		const seeded = await list.readOperatorServerList();
		await list.removeOperatorServer("notes", "admin@example.org", seeded.editedAt);
		list.bustOperatorServerListCache();
		expect((await list.readOperatorServerList()).servers).toEqual([]);
	});

	it("offers a server an admin adds on the very next read, with no restart", async () => {
		const empty = await list.readOperatorServerList();
		expect(await configuredMcpServers()).toEqual([]);
		await list.addOperatorServer({ name: "weather", url: "https://weather.example.org/mcp", guests: true }, "admin@example.org", empty.editedAt);
		const offered = await configuredMcpServers();
		expect(offered.map((s) => [s.name, s.guests, s.operator])).toEqual([["weather", true, true]]);
	});

	it("refuses a change made against a list someone else changed since it was loaded", async () => {
		const loaded = await list.readOperatorServerList();
		await list.addOperatorServer({ name: "one", url: "https://one.example.org/mcp", guests: false }, "a@example.org", loaded.editedAt);
		await expect(
			list.addOperatorServer({ name: "two", url: "https://two.example.org/mcp", guests: false }, "b@example.org", loaded.editedAt)
		).rejects.toBeInstanceOf(list.OperatorListConflictError);
		list.bustOperatorServerListCache();
		expect((await list.readOperatorServerList()).servers.map((s) => s.name)).toEqual(["one"]);
	});

	it("seeds nothing from an MCP_SERVERS that is not a JSON list, so a fixed one still seeds", async () => {
		cfg.MCP_SERVERS = "{not json";
		expect((await list.readOperatorServerList()).servers).toEqual([]);
		expect(rows.size).toBe(0);
		cfg.MCP_SERVERS = JSON.stringify([NOTES]);
		expect((await list.readOperatorServerList()).servers).toEqual([NOTES]);
	});
});
