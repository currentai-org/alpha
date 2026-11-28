import { describe, it, expect, beforeEach, vi } from "vitest";

// The env pepper behind a mocked config, and a one-table Postgres in memory: the insert keeps the first
// row and ignores later ones (onConflictDoNothing), as the real one does.
const h = vi.hoisted(() => ({
	pepper: "",
	row: null as { id: number; value: string } | null,
	inserts: 0,
	selects: 0,
}));
vi.mock("$lib/chat/server/config", () => ({
	config: {
		get CONTRIBUTION_IP_PEPPER() {
			return h.pepper;
		},
	},
}));
vi.mock("./client", () => ({
	getDb: () => ({
		insert: () => ({
			values: (v: { id: number; value: string }) => ({
				onConflictDoNothing: async () => {
					h.inserts++;
					if (!h.row) h.row = v;
				},
			}),
		}),
		select: () => ({
			from: () => ({
				where: async () => {
					h.selects++;
					return h.row ? [{ value: h.row.value }] : [];
				},
			}),
		}),
	}),
}));

import { ensureIpPepper, resetIpPepperForTest } from "./ipPepper";
import { hashIp } from "./ipHash";

const offVercel = {} as NodeJS.ProcessEnv;

describe("ensureIpPepper", () => {
	beforeEach(() => {
		h.pepper = "";
		h.row = null;
		h.inserts = 0;
		h.selects = 0;
		resetIpPepperForTest();
	});

	it("a set CONTRIBUTION_IP_PEPPER wins and the database is never touched", async () => {
		h.pepper = "env-pepper-0123456789abcdef";
		h.row = { id: 1, value: "stored-pepper" };
		expect(await ensureIpPepper(offVercel)).toBe("env");
		expect(h.inserts + h.selects).toBe(0);
		const viaEnv = hashIp("203.0.113.7", "rate-limit");
		h.pepper = "";
		resetIpPepperForTest();
		expect(await ensureIpPepper(offVercel)).toBe("stored");
		expect(hashIp("203.0.113.7", "rate-limit")).not.toBe(viaEnv);
	});

	it("an upgraded self-host with no pepper in .env gets per-address hashes, so its caps are on", async () => {
		expect(hashIp("203.0.113.7", "rate-limit")).toBeNull();
		expect(await ensureIpPepper(offVercel)).toBe("stored");
		expect(h.row?.value).toMatch(/^[0-9a-f]{64}$/);
		expect(hashIp("203.0.113.7", "rate-limit")).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it("two processes booting on one database use the same pepper", async () => {
		await ensureIpPepper(offVercel);
		const first = hashIp("203.0.113.7", "rate-limit");
		expect(first).not.toBeNull();
		resetIpPepperForTest(); // the second process: its own memory, the same table
		await ensureIpPepper(offVercel);
		expect(h.inserts).toBe(2);
		expect(hashIp("203.0.113.7", "rate-limit")).toBe(first);
	});

	it("on Vercel an unset pepper refuses to start, with no stored fallback", async () => {
		h.row = { id: 1, value: "stored-pepper" };
		await expect(ensureIpPepper({ VERCEL: "1" } as NodeJS.ProcessEnv)).rejects.toThrow(/unset on a Vercel deployment/);
		expect(h.inserts + h.selects).toBe(0);
		expect(hashIp("203.0.113.7", "rate-limit")).toBeNull();
	});
});
