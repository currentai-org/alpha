import { describe, expect, it } from "vitest";
import { gatewaySpendByUser } from "./gatewaySpend";

const on = { MODEL_GATEWAY_SENDS_USER: "true", OPENAI_BASE_URL: "http://money-cap:8000/api/v1/", OPENAI_API_KEY: "k" };

function fakeGateway(rows: Record<string, object>, seen: string[] = []): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		seen.push(`${url.pathname} ${new Headers(init?.headers).get("authorization")}`);
		const id = url.searchParams.get("external_id") ?? "";
		const row = rows[id];
		return new Response(JSON.stringify(row ? [{ external_id: id, ...row }] : []), { status: 200 });
	}) as typeof fetch;
}

describe("gatewaySpendByUser", () => {
	it("reads each person's spend from the gateway's end-user API with the service key", async () => {
		const seen: string[] = [];
		const got = await gatewaySpendByUser(
			["alice", "bob"],
			on,
			fakeGateway(
				{ alice: { spend: 0.42, current_tokens: 12000, current_requests: 7, next_budget_reset_at: "2027-01-01T00:00:00Z" } },
				seen
			)
		);
		expect(got.get("alice")).toEqual({ spendUsd: 0.42, tokens: 12000, requests: 7, resetsAt: "2027-01-01T00:00:00Z" });
		expect(got.has("bob")).toBe(false);
		expect(seen).toContain("/api/v1/end-users Bearer k");
	});

	it("asks nothing when the gateway is not counting people", async () => {
		const seen: string[] = [];
		const got = await gatewaySpendByUser(["alice"], { ...on, MODEL_GATEWAY_SENDS_USER: undefined }, fakeGateway({}, seen));
		expect(got.size).toBe(0);
		expect(seen).toEqual([]);
	});

	it("leaves a person out, never fails, when the gateway refuses or is down", async () => {
		const refusing = (async () => new Response("nope", { status: 403 })) as typeof fetch;
		const down = (async () => {
			throw new Error("ECONNREFUSED");
		}) as typeof fetch;
		expect((await gatewaySpendByUser(["alice"], on, refusing)).size).toBe(0);
		expect((await gatewaySpendByUser(["alice"], on, down)).size).toBe(0);
	});
});
