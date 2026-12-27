import { describe, expect, it } from "vitest";
import { claudeSignIn } from "./claudeSignIn.mjs";

const key = { REVIEW_ANTHROPIC_API_KEY: "stored" };
const rule = { REVIEW_FEDERATION_RULE_ID: "fdrl_1", REVIEW_FEDERATION_ORGANIZATION_ID: "org-1" };
const run = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://github.test/token?v=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "ask" };

// GitHub hands out a new identity each time, and Claude answers with `status`.
function services(status = 200) {
	const trades: Record<string, string>[] = [];
	let identities = 0;
	const fetchImpl = (async (url: string, init: RequestInit) => {
		if (url.startsWith("https://github.test/")) {
			expect(new URL(url).searchParams.get("audience")).toBe("https://api.anthropic.com");
			expect(init.headers).toEqual({ authorization: "Bearer ask" });
			return Response.json({ value: `identity-${++identities}` });
		}
		expect(url).toBe("https://api.anthropic.com/v1/oauth/token");
		trades.push(JSON.parse(String(init.body)));
		return Response.json({ access_token: `short-${trades.length}` }, { status });
	}) as typeof fetch;
	return { fetchImpl, trades };
}

describe("the reviewer's sign-in to Claude", () => {
	it("trades the run's identity for a short-lived token, with no key stored", async () => {
		const { fetchImpl, trades } = services();
		const headers = claudeSignIn({ env: { ...rule, ...run }, fetchImpl });
		expect(await headers()).toEqual({ authorization: "Bearer short-1" });
		expect(trades).toEqual([
			{
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion: "identity-1",
				federation_rule_id: "fdrl_1",
				organization_id: "org-1",
			},
		]);
	});

	it("prefers the run's identity while a key is still set", async () => {
		const headers = claudeSignIn({ env: { ...key, ...rule, ...run }, ...services() });
		expect(await headers()).toEqual({ authorization: "Bearer short-1" });
	});

	it("uses the stored key when the rule refuses the run, and says so", async () => {
		const lines: string[] = [];
		const headers = claudeSignIn({ env: { ...key, ...rule, ...run }, ...services(401), log: (l) => lines.push(l) });
		expect(await headers()).toEqual({ "x-api-key": "stored" });
		expect(lines.join()).toMatch(/Claude sign-in 401.*using the stored key/);
	});

	it.each([
		["there is no rule", { ...key, ...run }],
		["the run has no identity, as from a fork", { ...key, ...rule }],
	])("uses the stored key when %s", async (_, env) => {
		const { fetchImpl, trades } = services();
		expect(await claudeSignIn({ env, fetchImpl })()).toEqual({ "x-api-key": "stored" });
		expect(trades).toEqual([]);
	});

	it("fails with neither, and when the rule refuses a run that has no key", async () => {
		expect(() => claudeSignIn({ env: { ...rule } })).toThrow(/no federation rule and no key/);
		const refused = claudeSignIn({ env: { ...rule, ...run }, ...services(401) });
		await expect(refused()).rejects.toMatchObject({ status: 401 });
	});

	it("shares one token among requests, and trades a new identity once it is four minutes old", async () => {
		let at = 0;
		const { fetchImpl, trades } = services();
		const headers = claudeSignIn({ env: { ...rule, ...run }, fetchImpl, now: () => at });
		await Promise.all([headers(), headers()]);
		at = 4 * 60_000;
		expect(await headers()).toEqual({ authorization: "Bearer short-2" });
		expect(trades.map((t) => t.assertion)).toEqual(["identity-1", "identity-2"]);
	});
});
