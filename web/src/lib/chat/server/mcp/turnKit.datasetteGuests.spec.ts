// The operator's Datasette serves the operator's own tables, and a query's rows show in the answer and in
// X-ray, so a guest's turn is offered none of its tools unless DATASETTE_GUESTS=true opens them to guests.
// A signed-in person's turn gets them either way, and other configured servers are untouched.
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

async function offered(locals: App.Locals | undefined): Promise<string[]> {
	const kit = await mcpServersKitForTurn(
		{ conv: { _id: { toString: () => "c1" } } as never, ...(locals ? { locals } : {}) },
		async () => ({}),
		async () => [],
		{ googleFor: async () => undefined }
	);
	return (kit?.definitions ?? []).map((d) => d.function.name);
}

beforeEach(() => {
	cfg.MCP_SERVERS = JSON.stringify([{ name: "notes", url: "https://notes.example.com/mcp" }]);
	cfg.DATASETTE_MCP_URL = "http://datasette:8001/-/mcp";
	cfg.DATASETTE_GUESTS = undefined;
});

describe("the operator's Datasette in a turn", () => {
	it("is offered to no guest turn by default, while the other configured servers still are", async () => {
		const names = await offered(guest);
		expect(names.filter((n) => n.startsWith("datasette__"))).toEqual([]);
		expect(names).toContain("notes__execute_sql");
	});

	it("is offered to a signed-in person's turn", async () => {
		expect(await offered(signedIn)).toContain("datasette__execute_sql");
	});

	it("is offered to guests only when DATASETTE_GUESTS is true", async () => {
		cfg.DATASETTE_GUESTS = "yes";
		expect(await offered(guest)).not.toContain("datasette__execute_sql");
		cfg.DATASETTE_GUESTS = "true";
		expect(await offered(guest)).toContain("datasette__execute_sql");
	});

	it("covers an MCP_SERVERS entry named datasette too, since that is the operator's Datasette as well", async () => {
		cfg.MCP_SERVERS = JSON.stringify([{ name: "datasette", url: "https://data.example.org/-/mcp" }]);
		cfg.DATASETTE_MCP_URL = undefined;
		expect(await offered(guest)).toEqual([]);
		expect(await offered(signedIn)).toEqual(["datasette__execute_sql"]);
	});
});
