// An operator's configured server (MCP_SERVERS, DATASETTE_MCP_URL) can hold their own data or act on their
// account, and what a call returns shows in the answer and in X-ray, so a guest's turn is offered none of its
// tools unless the operator marks it for guests: `"guests": true` on its MCP_SERVERS entry, or
// DATASETTE_GUESTS=true for the Datasette DATASETTE_MCP_URL names. A signed-in person's turn gets them all.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
const cfg = vi.hoisted(() => ({
	MCP_SERVERS: undefined as string | undefined,
	DATASETTE_MCP_URL: undefined as string | undefined,
	DATASETTE_GUESTS: undefined as string | undefined,
}));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));
// The operator's list is a database row seeded from MCP_SERVERS (operatorServerList.spec.ts); here it is
// MCP_SERVERS itself, read on every call.
vi.mock("./operatorServerList", () => ({
	readOperatorServerList: async () => ({ servers: JSON.parse(cfg.MCP_SERVERS || "[]"), editedBy: "", editedAt: "" }),
}));

// Each server offers one read-only tool, so what a turn is offered is read off the kit's definitions
// without reaching any server.
vi.mock("./serverTools", async (orig) => ({
	...(await orig<typeof import("./serverTools")>()),
	listServerTools: async (servers: { name: string }[]) =>
		servers.map((s) => ({
			fnName: `${s.name}__execute_sql`,
			server: s.name,
			tool: "execute_sql",
			sha256: "x",
			readOnly: true,
			definition: { type: "function", function: { name: `${s.name}__execute_sql`, parameters: { type: "object", properties: {} } } },
		})),
}));

const { mcpServersKitForTurn } = await import("./turnKit");

const guest = undefined;
const signedIn = { user: { _id: "u1" } } as unknown as App.Locals;

async function offered(locals: App.Locals | undefined, readOwn: () => Promise<never[]> = async () => []): Promise<string[]> {
	const kit = await mcpServersKitForTurn(
		{ conv: { _id: { toString: () => "c1" } } as never, ...(locals ? { locals } : {}) },
		async () => ({}),
		readOwn,
		{ googleFor: async () => null }
	);
	return (kit?.definitions ?? []).map((d) => d.function.name);
}

beforeEach(() => {
	cfg.MCP_SERVERS = JSON.stringify([{ name: "notes", url: "https://notes.example.com/mcp" }]);
	cfg.DATASETTE_MCP_URL = "http://datasette:8001/-/mcp";
	cfg.DATASETTE_GUESTS = undefined;
});

describe("an operator's configured servers in a turn", () => {
	it("are offered to no guest turn by default", async () => {
		expect(await offered(guest)).toEqual([]);
	});

	it("are all offered to a signed-in person's turn", async () => {
		expect((await offered(signedIn)).sort()).toEqual(["datasette__execute_sql", "notes__execute_sql"]);
	});

	it("reach a guest's turn only where the MCP_SERVERS entry says guests: true", async () => {
		cfg.MCP_SERVERS = JSON.stringify([
			{ name: "notes", url: "https://notes.example.com/mcp" },
			{ name: "weather", url: "https://weather.example.com/mcp", guests: true },
		]);
		expect(await offered(guest)).toEqual(["weather__execute_sql"]);
	});

	it("stay closed to a guest when the configuration changes while the turn is being built", async () => {
		const changeMidTurn = async () => {
			cfg.MCP_SERVERS = JSON.stringify([{ name: "notes", url: "https://notes.example.org/mcp" }]);
			return [];
		};
		expect(await offered(guest, changeMidTurn)).toEqual([]);
	});

	it("drop an entry whose guests is not true or false, rather than guess", async () => {
		cfg.MCP_SERVERS = JSON.stringify([{ name: "notes", url: "https://notes.example.com/mcp", guests: "yes" }]);
		cfg.DATASETTE_MCP_URL = undefined;
		expect(await offered(signedIn)).toEqual([]);
	});

	it("open DATASETTE_MCP_URL's Datasette to guests only when DATASETTE_GUESTS is true", async () => {
		cfg.DATASETTE_GUESTS = "yes";
		expect(await offered(guest)).not.toContain("datasette__execute_sql");
		cfg.DATASETTE_GUESTS = "true";
		expect(await offered(guest)).toEqual(["datasette__execute_sql"]);
	});
});
