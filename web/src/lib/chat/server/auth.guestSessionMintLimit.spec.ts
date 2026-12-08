import { describe, it, expect, vi, beforeEach } from "vitest";

// A new guest session starts every per-session allowance over, so one address may start only
// GUEST_SESSIONS_PER_HOUR_PER_IP of them an hour. Only a request that would mint is counted: a guest
// who keeps their cookie is never refused, however many sessions their address has started.
//
// The event window is a real in-memory store here rather than a stubbed verdict, so the count, the
// refusal and the retry timing all come from eventWindow.ts as production runs it.
type Row = { type: string; ipHash?: string; createdAt: Date; expiresAt: Date };
const rows = vi.hoisted(() => [] as Row[]);
const live = (filter: Partial<Row> & { expiresAt?: { $gt: Date } }) => (r: Row) =>
	r.type === filter.type &&
	(filter.ipHash === undefined || r.ipHash === filter.ipHash) &&
	r.expiresAt > (filter.expiresAt?.$gt ?? new Date(0));

vi.mock("$lib/chat/server/database", () => ({
	collections: {
		sessions: { findOne: vi.fn(async () => null) },
		users: { findOne: vi.fn(async () => null) },
		semaphores: { deleteMany: vi.fn(async () => ({ acknowledged: true, deletedCount: 0 })) },
		messageEvents: {
			countDocuments: vi.fn(async (f: Parameters<typeof live>[0]) => rows.filter(live(f)).length),
			find: vi.fn((f: Parameters<typeof live>[0]) => ({ toArray: async () => rows.filter(live(f)) })),
			insertOne: vi.fn(async (doc: Row) => {
				rows.push(doc);
				return { acknowledged: true, insertedId: "x" };
			}),
		},
	},
}));

vi.mock("$lib/chat/server/db/ipHash", () => ({
	hashIp: (ip: string | null) => (ip ? `hash(${ip})` : null),
}));

const getClientAddress = vi.fn(() => "203.0.113.5");
vi.mock("$app/server", () => ({
	getRequestEvent: () => ({ getClientAddress: () => getClientAddress() }),
}));

vi.mock("$lib/chat/server/betterAuth", () => ({
	getAuth: () => ({ api: { getSession: async () => null } }),
}));

import { authenticateRequest } from "./auth";
import { GuestSessionMintRefused } from "./db/guestSessionMintAllowance";
import { GUEST_SESSIONS_PER_HOUR_PER_IP } from "../../../../config/usageLimits";
import { collections } from "$lib/chat/server/database";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the mocked collections carry no types
const sessionsFindOne = vi.mocked((collections as any).sessions.findOne);

const url = new URL("http://localhost/chat/");
const noCookies = { get: () => undefined } as unknown as Parameters<typeof authenticateRequest>[1];

/** `n` earlier mints from `ip`, the oldest of them expiring `oldestExpiresInSec` from now. */
function priorMints(ip: string, n: number, oldestExpiresInSec: number) {
	const now = Date.now();
	for (let i = 0; i < n; i++) {
		rows.push({
			type: "guest-session-mint",
			ipHash: `hash(${ip})`,
			createdAt: new Date(now),
			expiresAt: new Date(now + (oldestExpiresInSec + i) * 1000),
		});
	}
}

describe("guest session mints are limited per address, and only mints are counted", () => {
	beforeEach(() => {
		rows.length = 0;
		getClientAddress.mockReset().mockReturnValue("203.0.113.5");
		sessionsFindOne.mockReset().mockResolvedValue(null);
	});

	it("refuses a cookie-less request once its address has started the hourly limit, saying when to retry", async () => {
		priorMints("203.0.113.5", GUEST_SESSIONS_PER_HOUR_PER_IP - 1, 90);

		const last = await authenticateRequest(new Headers(), noCookies, url);
		expect(last.mintedSession).toBe(true);

		const refused = await authenticateRequest(new Headers(), noCookies, url).catch((e: unknown) => e);
		expect(refused).toBeInstanceOf(GuestSessionMintRefused);
		// The oldest counted mint leaves the window in 90 s, which is when one more fits.
		expect((refused as GuestSessionMintRefused).retryAfterSeconds).toBeGreaterThanOrEqual(89);
		expect((refused as GuestSessionMintRefused).retryAfterSeconds).toBeLessThanOrEqual(91);
		// A refused request is not counted, so a room at the limit gets room back on time.
		expect(rows.filter((r) => r.ipHash === "hash(203.0.113.5)")).toHaveLength(GUEST_SESSIONS_PER_HOUR_PER_IP);
	});

	it("still mints for another address while one is over the limit", async () => {
		priorMints("203.0.113.5", GUEST_SESSIONS_PER_HOUR_PER_IP, 90);
		getClientAddress.mockReturnValue("198.51.100.7");

		const result = await authenticateRequest(new Headers(), noCookies, url);

		expect(result.mintedSession).toBe(true);
	});

	it("keeps a guest who holds a cookie on their session when their address is over the limit", async () => {
		priorMints("203.0.113.5", GUEST_SESSIONS_PER_HOUR_PER_IP, 90);
		const token = "11111111-2222-3333-4444-555555555555";
		const withCookie = {
			get: (name: string) => (name === "hf-chat" ? token : undefined),
		} as unknown as Parameters<typeof authenticateRequest>[1];
		sessionsFindOne.mockResolvedValue({ sessionId: "irrelevant", userId: undefined });

		const result = await authenticateRequest(new Headers(), withCookie, url);

		expect(result.mintedSession).toBeFalsy();
		expect(result.secretSessionId).toBe(token);
	});

	it("mints when the address can't be hashed, rather than counting every unhashed request together", async () => {
		priorMints("203.0.113.5", GUEST_SESSIONS_PER_HOUR_PER_IP, 90);
		getClientAddress.mockImplementation(() => {
			throw new Error("no client address");
		});

		const result = await authenticateRequest(new Headers(), noCookies, url);

		expect(result.mintedSession).toBe(true);
	});
});
