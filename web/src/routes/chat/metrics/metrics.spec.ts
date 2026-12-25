import { describe, it, expect, vi, beforeEach } from "vitest";

const cfg: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({ config: new Proxy({}, { get: (_t, k: string) => cfg[k] }) }));
vi.mock("$lib/chat/server/metrics", () => ({
	MetricsServer: { getInstance: () => ({ render: async () => "search_engine_skipped_total 0\n" }) },
}));

const { GET } = await import("./+server");
const get = (authorization?: string) =>
	GET({ request: new Request("https://chat.example/chat/metrics", { headers: authorization ? { authorization } : {} }) });

describe("the public metrics route answers only the holder of METRICS_TOKEN", () => {
	beforeEach(() => {
		for (const k of Object.keys(cfg)) delete cfg[k];
		cfg.METRICS_ENABLED = "true";
	});

	it("is not found when metrics are on but no token is set", async () => {
		expect((await get()).status).toBe(404);
	});

	it("refuses a request with no bearer, or the wrong one", async () => {
		cfg.METRICS_TOKEN = "metrics-route-sentinel";
		expect((await get()).status).toBe(401);
		expect((await get("Bearer metrics-route-sentinex")).status).toBe(401);
		expect((await get("metrics-route-sentinel")).status).toBe(401);
	});

	it("serves the counters to the right bearer", async () => {
		cfg.METRICS_TOKEN = "metrics-route-sentinel";
		const res = await get("Bearer metrics-route-sentinel");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("search_engine_skipped_total");
	});

	it("is not found when metrics are off, token or not", async () => {
		cfg.METRICS_ENABLED = "";
		cfg.METRICS_TOKEN = "metrics-route-sentinel";
		expect((await get("Bearer metrics-route-sentinel")).status).toBe(404);
	});
});
