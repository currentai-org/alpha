// With AGENT_SERVICE_KEY set, the token chat sends the sandbox service expires within five minutes: an HS256 JWT
// for `alpha-web` signed with that key, reused until a minute before it expires and then replaced. With only
// AGENT_SERVICE_TOKEN set, that token is sent as the operator set it. The visitor's subject, which names their
// sandboxes and stored files, stays the same across tokens.
import { createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const cfg: Record<string, string | undefined> = {};
vi.mock("$lib/chat/server/config", () => ({ config: new Proxy({}, { get: (_t, k) => cfg[String(k)] }) }));

const { agentServiceHeaders, agentServiceToken, deriveAgentSubject, mintAgentServiceToken } = await import("./agentService");

// A fresh signing key per run, so the spec holds no key-shaped literal.
const KEY = randomBytes(32).toString("hex");

function claimsOf(token: string, key: string): Record<string, unknown> {
	const [header, payload, signature] = token.split(".");
	const expected = createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url");
	expect(signature, "the signature is not HMAC-SHA256 of the token under the key").toBe(expected);
	expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
	return JSON.parse(Buffer.from(payload, "base64url").toString());
}

afterEach(() => {
	for (const k of Object.keys(cfg)) delete cfg[k];
	vi.useRealTimers();
});

describe("the token chat sends the sandbox service", () => {
	it("is signed with AGENT_SERVICE_KEY and expires within five minutes", () => {
		cfg.AGENT_SERVICE_KEY = KEY;
		const now = Math.floor(Date.now() / 1000);
		const claims = claimsOf(agentServiceToken(), KEY);
		expect(claims.sub).toBe("alpha-web");
		expect(claims.exp).toBeGreaterThan(now);
		expect(claims.exp).toBeLessThanOrEqual(now + 300 + 1);
	});

	it("is reused while more than a minute is left, then replaced by one with a later exp", () => {
		const first = mintAgentServiceToken(KEY, 1_000_000);
		expect(mintAgentServiceToken(KEY, 1_000_000 + 239)).toBe(first);
		const next = mintAgentServiceToken(KEY, 1_000_000 + 241);
		expect(next).not.toBe(first);
		expect(claimsOf(next, KEY).exp).toBe(1_000_000 + 241 + 300);
	});

	it("is the operator's AGENT_SERVICE_TOKEN when no key is set", () => {
		cfg.AGENT_SERVICE_TOKEN = " operator-token ";
		expect(agentServiceToken()).toBe("operator-token");
	});
});

describe("the subject that names a visitor's sandboxes", () => {
	const subjectAt = (seconds: number) => {
		vi.setSystemTime(seconds * 1000);
		const locals = { user: { _id: "account-1" } } as unknown as App.Locals;
		return { ...agentServiceHeaders(agentServiceToken(), locals) };
	};

	it("is the same after the minted token is replaced", () => {
		cfg.AGENT_SERVICE_KEY = KEY;
		vi.useFakeTimers();
		const before = subjectAt(2_000_000);
		const after = subjectAt(2_000_000 + 3600);
		expect(after.authorization, "the token was not replaced, so this checks nothing").not.toBe(before.authorization);
		expect(before["x-agent-subject"]).toMatch(/^[0-9a-f]{32}$/);
		expect(after["x-agent-subject"]).toBe(before["x-agent-subject"]);
	});

	it("differs between two visitors", () => {
		cfg.AGENT_SERVICE_KEY = KEY;
		expect(deriveAgentSubject("tok", "account-1")).not.toBe(deriveAgentSubject("tok", "account-2"));
	});

	it("is keyed on the operator's token when no key is set", () => {
		expect(deriveAgentSubject("tok-a", "account-1")).not.toBe(deriveAgentSubject("tok-b", "account-1"));
	});
});
