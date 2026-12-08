// /admin → MCP servers changes which servers every turn may call, so only a role holding `config: write` (the
// admin role) may add or remove one: a signed-in person with any other role gets 403, and a visitor who is not
// signed in gets 401, before the list is read or written.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/config", () => ({ config: {} }));
vi.mock("$lib/chat/server/db/adminAudit", () => ({ logAdminActionSafe: vi.fn() }));
const store = vi.hoisted(() => ({
	servers: [] as { name: string; url: string; guests?: boolean }[],
	addOperatorServer: vi.fn(),
	removeOperatorServer: vi.fn(),
}));
vi.mock("$lib/chat/server/mcp/operatorServerList", () => ({
	readOperatorServerList: async () => ({ servers: store.servers, editedBy: "", editedAt: "t0" }),
	addOperatorServer: store.addOperatorServer,
	removeOperatorServer: store.removeOperatorServer,
	OperatorListConflictError: class extends Error {},
}));

const { actions } = await import("./+page.server");

function event(role: string | undefined, fields: Record<string, string>) {
	const form = new FormData();
	for (const [k, v] of Object.entries(fields)) form.set(k, v);
	return {
		request: new Request("http://localhost/chat/admin/mcp", { method: "POST", body: form }),
		locals: role === undefined ? {} : { user: { _id: "u1", email: "p@example.org", role } },
		cookies: {},
		getClientAddress: () => "127.0.0.1",
	} as never;
}

const ADD = { name: "weather", url: "https://weather.example.org/mcp", guests: "on", editedAt: "t0" };

async function status(p: unknown): Promise<number | undefined> {
	try {
		await p;
		return undefined;
	} catch (e) {
		return (e as { status?: number }).status;
	}
}

beforeEach(() => {
	store.servers = [{ name: "notes", url: "https://notes.example.com/mcp" }];
	store.addOperatorServer.mockReset();
	store.removeOperatorServer.mockReset().mockResolvedValue({ servers: [] });
});

describe("/admin → MCP servers write routes", () => {
	for (const role of ["user", "operator", "editor"]) {
		it(`refuse a signed-in ${role} with 403 and change nothing`, async () => {
			expect(await status(actions.add(event(role, ADD)))).toBe(403);
			expect(await status(actions.remove(event(role, { name: "notes", editedAt: "t0" })))).toBe(403);
			expect(store.addOperatorServer).not.toHaveBeenCalled();
			expect(store.removeOperatorServer).not.toHaveBeenCalled();
		});
	}

	it("refuse a visitor who is not signed in with 401", async () => {
		expect(await status(actions.add(event(undefined, ADD)))).toBe(401);
		expect(store.addOperatorServer).not.toHaveBeenCalled();
	});

	it("let an admin add a server by URL, marked for guests", async () => {
		expect(await actions.add(event("admin", ADD))).toEqual({ added: "weather" });
		expect(store.addOperatorServer).toHaveBeenCalledWith(
			{ name: "weather", url: "https://weather.example.org/mcp", guests: true },
			"p@example.org",
			"t0"
		);
	});

	it("let an admin remove a server", async () => {
		expect(await actions.remove(event("admin", { name: "notes", editedAt: "t0" }))).toEqual({ removed: "notes" });
	});

	it("refuse an admin's server whose name is taken or whose URL is not https", async () => {
		const taken = await actions.add(event("admin", { ...ADD, name: "notes" }));
		expect((taken as { status: number }).status).toBe(400);
		const plain = await actions.add(event("admin", { ...ADD, url: "http://weather.example.org/mcp" }));
		expect((plain as { status: number }).status).toBe(400);
		expect(store.addOperatorServer).not.toHaveBeenCalled();
	});
});
