// A chat API request with a bearer token and no session is answered 401, and the token is sent nowhere.
// The real hook and the real authenticateRequest run here: every outside call goes through the stubbed fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/database", () => ({
	collections: {
		sessions: { findOne: vi.fn(async () => null) },
		users: { findOne: vi.fn(async () => null) },
		tokenCaches: { findOne: vi.fn(async () => null) },
		semaphores: { deleteMany: vi.fn(async () => ({ acknowledged: true, deletedCount: 0 })) },
		messageEvents: {
			countDocuments: vi.fn(async () => 0),
			find: vi.fn(() => ({ toArray: async () => [] })),
			insertOne: vi.fn(async () => ({ acknowledged: true, insertedId: "x" })),
		},
	},
}));
vi.mock("$lib/chat/server/betterAuth", () => ({
	getAuth: () => ({ api: { getSession: async () => null } }),
}));
vi.mock("$lib/chat/server/models", () => ({
	ensureModelsReady: vi.fn(async () => {}),
	registryCanServe: () => true,
}));
vi.mock("$app/server", () => ({
	getRequestEvent: () => ({ getClientAddress: () => "203.0.113.5" }),
}));

const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
const resolve = vi.fn(async () => new Response("resolved", { status: 200 }));

beforeEach(() => {
	fetchMock.mockClear();
	resolve.mockClear();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function withBearer(pathname: string): Promise<Response> {
	const { handleRequest } = await import("$lib/chat/server/hooks/handle");
	const url = new URL(`https://alpha.example.org${pathname}`);
	const request = new Request(url, { headers: { accept: "application/json", authorization: "Bearer not-ours" } });
	const cookies = { get: () => undefined, set: vi.fn(), delete: vi.fn() };
	const event = { url, request, locals: {}, route: { id: null }, params: {}, cookies, setHeaders: vi.fn() };
	return handleRequest({ event, resolve } as never);
}

describe("a bearer token the chat API doesn't know", () => {
	it("is answered 401 without reaching the route or any outside host", async () => {
		const res = await withBearer("/chat/api/v2/conversations");

		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "Unauthorized" });
		expect(resolve).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each(["cleanup", "temporary-sweep", "probes", "warm"])(
		"on the scheduled job %s reaches the route, which checks it itself",
		async (job) => {
			const res = await withBearer(`/chat/api/${job}`);

			expect(res.status).toBe(200);
			expect(resolve).toHaveBeenCalledTimes(1);
		}
	);
});
