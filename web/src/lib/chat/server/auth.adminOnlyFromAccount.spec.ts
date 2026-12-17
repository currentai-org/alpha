// Only the account's own stored admin flag makes a session admin. A request carrying an `admin-proof` cookie,
// even one that is an HMAC of its own session id under ADMIN_TOKEN with ADMIN_CLI_LOGIN=true, gets no admin.
import { describe, it, expect, vi, beforeEach } from "vitest";

const usersFindOne = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock("$lib/chat/server/database", () => ({
	collections: {
		users: { findOne: usersFindOne, insertOne: vi.fn(async () => ({})) },
		sessions: { findOne: vi.fn(async () => null) },
		conversations: { updateMany: vi.fn(async () => ({})) },
		settings: { updateOne: vi.fn(async () => ({ matchedCount: 0 })), insertOne: vi.fn(async () => ({})) },
		semaphores: { deleteMany: vi.fn(async () => ({ acknowledged: true, deletedCount: 0 })) },
	},
}));
vi.mock("$lib/chat/server/db/client", () => ({ withTransaction: (fn: () => Promise<unknown>) => fn() }));

const getSession = vi.fn(async () => null as unknown);
vi.mock("$lib/chat/server/betterAuth", () => ({ getAuth: () => ({ api: { getSession } }) }));

const ADMIN_TOKEN = "spec-admin-token";
vi.mock("$lib/chat/server/config", async (importOriginal) => {
	const real = await importOriginal<typeof import("$lib/chat/server/config")>();
	const overrides: Record<string, string> = { ADMIN_CLI_LOGIN: "true", ADMIN_TOKEN };
	return {
		...real,
		config: new Proxy(real.config, {
			get: (target, key) => (typeof key === "string" && key in overrides ? overrides[key] : Reflect.get(target, key)),
		}),
	};
});

const { authenticateRequest } = await import("./auth");
const { sha256 } = await import("$lib/chat/utils/sha256");
const { hmacSha256 } = await import("./crypto");

const url = new URL("http://localhost/chat/");
const withCookies = (jar: Record<string, string>) =>
	({ get: (name: string) => jar[name] }) as unknown as Parameters<typeof authenticateRequest>[1];

describe("who is admin", () => {
	beforeEach(() => getSession.mockReset());

	it("a signed-in member with an admin-proof cookie for their own session is not admin", async () => {
		usersFindOne.mockResolvedValueOnce({
			_id: { toHexString: () => "member" },
			name: "Mo",
			email: "mo@example.org",
			isAdmin: false,
		});
		getSession.mockResolvedValueOnce({
			user: { id: "ba_member", name: "Mo", email: "mo@example.org", image: null },
			session: { token: "ba_session_member" },
		});
		const proof = await hmacSha256(ADMIN_TOKEN, await sha256("ba_session_member"));

		const result = await authenticateRequest(new Headers(), withCookies({ "admin-proof": proof }), url);

		expect(result.user).toBeDefined();
		expect(result.isAdmin).toBe(false);
	});

	it("an account whose stored flag says admin is admin", async () => {
		usersFindOne.mockResolvedValueOnce({
			_id: { toHexString: () => "owner" },
			name: "Ada",
			email: "ada@example.org",
			isAdmin: true,
		});
		getSession.mockResolvedValueOnce({
			user: { id: "ba_owner", name: "Ada", email: "ada@example.org", image: null },
			session: { token: "ba_session_owner" },
		});

		const result = await authenticateRequest(new Headers(), withCookies({}), url);

		expect(result.isAdmin).toBe(true);
	});
});
