// A server added in /admin → MCP servers is reached only at a public address: the add is refused for a URL on a
// private network, by IP or by a name that resolves there, and a saved entry marked as added in /admin is parsed
// with the strict URL rule and fetched through the strict fetch. An MCP_SERVERS entry keeps the 10.0.0.0/8 range.
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
	ensureFlagsPolled: async () => {},
}));

const { checkOperatorServer } = await import("./operatorServerCheck");
const { parseMcpServers } = await import("./servers");
const { resolvesToStrictUnsafe } = await import("$lib/chat/server/urlSafety");

const publicName = async () => false;
const form = (url: string) => ({ name: "notes", url, guests: "" });

describe("an MCP server added in /admin", () => {
	it("is refused at a 10.0.0.0/8 or fc00::/7 address", async () => {
		for (const url of ["https://10.1.2.3/mcp", "https://[fd00::1]/mcp"]) {
			const res = await checkOperatorServer(form(url), [], publicName);
			expect(res.ok, url).toBe(false);
		}
	});

	it("is refused at a name that resolves to a private address", async () => {
		const res = await checkOperatorServer(form("https://mcp.internal/mcp"), [], async (host) => host === "mcp.internal");
		expect(res).toEqual({ ok: false, error: expect.stringContaining("public address") });
	});

	it("is accepted at a public https address", async () => {
		const res = await checkOperatorServer(form("https://mcp.example.org/mcp"), [], publicName);
		expect(res).toEqual({ ok: true, entry: { name: "notes", url: "https://mcp.example.org/mcp", guests: false } });
	});

	it("counts a name as private when any address it resolves to is", async () => {
		const lookup = async () => [{ address: "93.184.215.14" }, { address: "10.0.0.7" }];
		expect(await resolvesToStrictUnsafe("mcp.example.org", lookup)).toBe(true);
		expect(await resolvesToStrictUnsafe("mcp.example.org", async () => [{ address: "93.184.215.14" }])).toBe(false);
	});
});

describe("a saved operator server", () => {
	it("is dropped at a 10.0.0.0/8 address when it was added in /admin, and kept when it came from MCP_SERVERS", () => {
		const raw = JSON.stringify([
			{ name: "fromadmin", url: "https://10.1.2.3/mcp", admin: true },
			{ name: "fromenv", url: "https://10.1.2.4/mcp" },
		]);
		expect(parseMcpServers(raw).map((s) => s.name)).toEqual(["fromenv"]);
	});

	it("is fetched through the strict fetch when it was added in /admin", async () => {
		const ok = async () => new Response("{}", { status: 200 });
		const strictFetch = vi.fn(ok);
		const baseFetch = vi.fn(ok);
		const raw = JSON.stringify([
			{ name: "fromadmin", url: "https://mcp.example.org/mcp", admin: true },
			{ name: "fromenv", url: "https://env.example.org/mcp" },
		]);
		const [fromAdmin, fromEnv] = parseMcpServers(raw, { strictFetch, baseFetch });
		await fromAdmin.fetch("https://mcp.example.org/mcp", {});
		expect(strictFetch).toHaveBeenCalledTimes(1);
		expect(baseFetch).not.toHaveBeenCalled();
		await fromEnv.fetch("https://env.example.org/mcp", {});
		expect(baseFetch).toHaveBeenCalledTimes(1);
	});
});
