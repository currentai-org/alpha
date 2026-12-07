// A parked task is announced once per browser: every tab and every reload share the record, so the second tab
// to see the same parked task stays quiet, and the record keeps only the newest ids.
import { describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({ page: { params: {} } }));

const { claimNotification } = await import("./taskParkedNotification");

function memoryStorage() {
	const items = new Map<string, string>();
	return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), items };
}

describe("a parked task's notification is claimed once per browser", () => {
	it("the first tab claims it and a second tab, or a reload, does not", () => {
		const storage = memoryStorage();
		expect(claimNotification("t1", storage)).toBe(true);
		expect(claimNotification("t1", storage)).toBe(false);
		expect(claimNotification("t2", storage)).toBe(true);
	});

	it("starts a fresh record from one it cannot read, and keeps only the newest 50 ids", () => {
		const storage = memoryStorage();
		storage.setItem("alpha:parked-tasks-notified", "not json");
		expect(claimNotification("t0", storage)).toBe(true);
		for (let i = 1; i <= 60; i++) claimNotification(`t${i}`, storage);
		const kept = JSON.parse(storage.getItem("alpha:parked-tasks-notified")!) as string[];
		expect(kept).toHaveLength(50);
		expect(kept.at(-1)).toBe("t60");
		expect(claimNotification("t0", storage), "an id past the cap may be claimed again").toBe(true);
	});
});
