// A Datasette the operator names in DATASETTE_MCP_URL is offered as the `datasette` MCP server, at an
// http address on the operator's own network that MCP_SERVERS's https rule refuses, and its fetch goes to
// that origin and nowhere else.
import { beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("$lib/chat/server/logger", () => ({ logger: log }));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
const cfg = vi.hoisted(() => ({ MCP_SERVERS: undefined as string | undefined, DATASETTE_MCP_URL: undefined as string | undefined }));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));
// The operator's list is a database row seeded from MCP_SERVERS (operatorServerList.spec.ts); here it is
// MCP_SERVERS itself, read on every call.
vi.mock("./operatorServerList", () => ({
	readOperatorServerList: async () => ({ servers: JSON.parse(cfg.MCP_SERVERS || "[]"), editedBy: "", editedAt: "" }),
}));


const { configuredMcpServers, datasetteServer, DATASETTE_SERVER_NAME } = await import("./servers");
const { mcpServersKit } = await import("./serversKit");
type ServerTool = import("./serverTools").ServerTool;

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

	it("is offered after the MCP_SERVERS list, which keeps its own https rule", async () => {
		cfg.MCP_SERVERS = JSON.stringify([
			{ name: "notes", url: "https://notes.example.com/mcp" },
			{ name: "inside", url: "http://datasette:8001/-/mcp" },
		]);
		cfg.DATASETTE_MCP_URL = COMPOSE_URL;
		expect((await configuredMcpServers()).map((s) => s.name)).toEqual(["notes", DATASETTE_SERVER_NAME]);
	});

	it("gives way to an MCP_SERVERS entry already named datasette, and says so", async () => {
		cfg.MCP_SERVERS = JSON.stringify([{ name: "datasette", url: "https://data.example.org/-/mcp" }]);
		cfg.DATASETTE_MCP_URL = COMPOSE_URL;
		const servers = await configuredMcpServers();
		expect(servers).toHaveLength(1);
		expect(servers[0].url).toBe("https://data.example.org/-/mcp");
		expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ server: "datasette" }), expect.stringContaining("left out"));
	});
});

describe("a Datasette query in the trace", () => {
	it("shows the SQL it ran and the rows that came back, as the sandbox's code and output are", async () => {
		const sql = "select species from records where street = 'Quillfeather Lane' and planted = 2019";
		const rows = JSON.stringify({ rows: [{ species: "Wild service tree (Sorbus torminalis)" }] });
		const tool = {
			fnName: "datasette__execute_sql",
			server: DATASETTE_SERVER_NAME,
			tool: "execute_sql",
			sha256: "x",
			readOnly: true,
			definition: { type: "function", function: { name: "datasette__execute_sql", parameters: { type: "object", properties: {} } } },
		} as unknown as ServerTool;
		const connect = async () => ({
			tools: [{ name: "execute_sql", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, openWorldHint: false } }],
			openaiTools: [],
			call: async () => ({ kind: "text" as const, text: rows }),
			close: async () => {},
		});
		const kit = mcpServersKit({
			tools: [tool],
			servers: [datasetteServer(COMPOSE_URL)!],
			policies: { [tool.fnName]: "allow" },
			shownServers: [DATASETTE_SERVER_NAME],
			connect: connect as never,
		});
		const out = await kit.run({ id: "c1", name: tool.fnName, arguments: JSON.stringify({ database: "town", sql }) });
		expect(out.mcpCall).toMatchObject({ server: DATASETTE_SERVER_NAME, tool: "execute_sql", outcome: "ok", input: sql });
		expect(out.mcpCall?.output).toContain("Sorbus torminalis");
	});
});
