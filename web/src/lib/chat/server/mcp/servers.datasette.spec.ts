// A Datasette the operator names in DATASETTE_MCP_URL is offered as the `datasette` MCP server, at an
// http address on the operator's own network that MCP_SERVERS's https rule refuses, and its fetch goes to
// that origin and nowhere else.
import { beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("$lib/chat/server/logger", () => ({ logger: log }));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
const cfg = vi.hoisted(() => ({ MCP_SERVERS: undefined as string | undefined, DATASETTE_MCP_URL: undefined as string | undefined }));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));

const { configuredMcpServers, datasetteServer, DATASETTE_SERVER_NAME } = await import("./servers");

const COMPOSE_URL = "http://datasette:8001/-/mcp";

beforeEach(() => {
	cfg.MCP_SERVERS = undefined;
	cfg.DATASETTE_MCP_URL = undefined;
	log.error.mockClear();
});

describe("the Datasette named by DATASETTE_MCP_URL", () => {
	it("is a server named datasette at the compose network's http address, sending no header", () => {
		const s = datasetteServer(COMPOSE_URL)!;
		expect(s.name).toBe(DATASETTE_SERVER_NAME);
		expect(s.url).toBe(COMPOSE_URL);
		expect(s.origin).toBe("http://datasette:8001");
		expect(s.headers).toEqual({});
	});

	it("reaches its own origin and refuses any other before sending", async () => {
		const base = vi.fn(async () => new Response("{}", { status: 200 }));
		const s = datasetteServer(COMPOSE_URL, base)!;
		await s.fetch(COMPOSE_URL, { method: "POST" });
		expect(base).toHaveBeenCalledTimes(1);
		await expect(s.fetch("http://db:5432/", { method: "POST" })).rejects.toThrow(/only to http:\/\/datasette:8001/);
		expect(base).toHaveBeenCalledTimes(1);
	});

	it("is absent when unset, and left out with an error when the value is not an http(s) URL", () => {
		expect(datasetteServer(undefined)).toBeNull();
		expect(datasetteServer("  ")).toBeNull();
		expect(log.error).not.toHaveBeenCalled();
		expect(datasetteServer("datasette:8001/-/mcp")).toBeNull();
		expect(datasetteServer("file:///data/town.db")).toBeNull();
		expect(log.error).toHaveBeenCalledTimes(2);
	});

	it("is offered after the MCP_SERVERS list, which keeps its own https rule", () => {
		cfg.MCP_SERVERS = JSON.stringify([
			{ name: "notes", url: "https://notes.example.com/mcp" },
			{ name: "inside", url: "http://datasette:8001/-/mcp" },
		]);
		cfg.DATASETTE_MCP_URL = COMPOSE_URL;
		expect(configuredMcpServers().map((s) => s.name)).toEqual(["notes", DATASETTE_SERVER_NAME]);
	});

	it("gives way to an MCP_SERVERS entry already named datasette, and says so", () => {
		cfg.MCP_SERVERS = JSON.stringify([{ name: "datasette", url: "https://data.example.org/-/mcp" }]);
		cfg.DATASETTE_MCP_URL = COMPOSE_URL;
		const servers = configuredMcpServers();
		expect(servers).toHaveLength(1);
		expect(servers[0].url).toBe("https://data.example.org/-/mcp");
		expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ server: "datasette" }), expect.stringContaining("left out"));
	});
});
