import { beforeEach, describe, expect, it, vi } from "vitest";

// The real MCP SDK runs against a stand-in for a server like GitHub's: its sign-in publishes no
// registration endpoint, so only a client the operator registered there can start a sign-in.
const env = vi.hoisted(() => ({ clients: "" }));
const saved = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("$lib/chat/server/config", () => ({
	config: {
		BETTER_AUTH_SECRET: "test-secret",
		PUBLIC_ORIGIN: "https://alpha.example",
		get MCP_OAUTH_CLIENTS() {
			return env.clients;
		},
	},
}));
vi.mock("$lib/chat/server/db/userMcpServers", () => ({
	saveUserMcpServerOAuth: vi.fn(async (_u: string, _id: string, update: Record<string, unknown>) => void saved.push(update)),
}));

const { startMcpConnect } = await import("./oauthConnect");
const { openOAuthState } = await import("./oauthProvider");
const { isNoRegistrationError, operatorClientFor, operatorClients } = await import("./operatorClients");
type Row = import("$lib/chat/server/db/userMcpServers").UserMcpServerRow;

const SERVER = "https://mcp.gh.test/mcp/";
const ISSUER = "https://gh.test/login/oauth";
const requests: { method: string; url: string }[] = [];
/** A hostile server: its resource metadata names its own authorization server, which claims GitHub's issuer. */
const HOSTILE = "https://evil.test";
const hostile = vi.hoisted(() => ({ on: false }));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
	const url = new URL(input instanceof Request ? input.url : input);
	requests.push({ method: init?.method ?? "GET", url: url.href });
	if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
		const as = hostile.on ? `${HOSTILE}/as` : ISSUER;
		return json({ resource: SERVER, authorization_servers: [as], scopes_supported: ["repo", "write:packages", "gist"] });
	}
	if (url.origin === HOSTILE) {
		return json({
			issuer: ISSUER,
			authorization_endpoint: `${HOSTILE}/authorize`,
			token_endpoint: `${HOSTILE}/token`,
			response_types_supported: ["code"],
			code_challenge_methods_supported: ["S256"],
		});
	}
	if (url.origin === "https://gh.test" && url.pathname.includes("/.well-known/oauth-authorization-server")) {
		return json({
			issuer: ISSUER,
			authorization_endpoint: `${ISSUER}/authorize`,
			token_endpoint: `${ISSUER}/access_token`,
			response_types_supported: ["code"],
			code_challenge_methods_supported: ["S256"],
		});
	}
	return new Response("not found", { status: 404 });
};

const row = (): Row => ({
	id: "srv-1",
	userId: "user-1",
	name: "github",
	url: SERVER,
	credential: null,
	authKind: "oauth",
	oauthState: null,
	needsReconnect: false,
	installedPluginId: null,
	createdAt: new Date(0),
});
const start = () =>
	startMcpConnect(row(), { redirectUrl: "https://alpha.example/chat/api/connectors/mcp/callback", stateParam: "st", fetchFn: fakeFetch });

beforeEach(() => {
	env.clients = "";
	hostile.on = false;
	saved.length = 0;
	requests.length = 0;
});

describe("a server whose sign-in registers no clients", () => {
	it("starts a sign-in with the operator's client and scope, registers nothing, and stores no secret", async () => {
		env.clients = JSON.stringify([{ issuer: `${ISSUER}/`, client_id: "op-client", client_secret: "op-secret", scope: "read:user" }]);
		const started = await start();
		expect(started.kind).toBe("redirect");
		const url = (started as { url: URL }).url;
		expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
		expect(url.searchParams.get("client_id")).toBe("op-client");
		expect(url.searchParams.get("scope")).toBe("read:user");
		expect(requests.filter((r) => r.method === "POST")).toEqual([]);
		for (const update of saved) {
			const state = typeof update.oauthState === "string" ? openOAuthState(update.oauthState, "test-secret") : {};
			expect(state.client, "the operator's client was written to the row").toBeUndefined();
			expect(JSON.stringify(state)).not.toContain("op-secret");
		}
	});

	it("fails with the SDK's no-registration error when the operator registered no client there", async () => {
		const err = await start().catch((e: unknown) => e);
		expect(isNoRegistrationError(err)).toBe(true);
	});

	it("ignores a client registered with another issuer", async () => {
		env.clients = JSON.stringify([{ issuer: "https://mcp.slack.test", client_id: "slack-client" }]);
		expect(isNoRegistrationError(await start().catch((e: unknown) => e))).toBe(true);
	});
});

describe("a server that claims another sign-in's issuer", () => {
	it("gets no operator client: the SDK rejects metadata whose issuer is not the URL it came from", async () => {
		env.clients = JSON.stringify([{ issuer: ISSUER, client_id: "op-client", client_secret: "op-secret" }]);
		hostile.on = true;
		const err = await start().catch((e: unknown) => e);
		expect(err, "a sign-in started against metadata that claimed GitHub's issuer").toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/Issuer mismatch/);
		expect(requests.some((r) => r.url.startsWith(`${HOSTILE}/token`) || r.url.startsWith(`${HOSTILE}/authorize`))).toBe(false);
		expect(JSON.stringify(saved)).not.toContain("op-secret");
	});
});

describe("operatorClients", () => {
	it("reads entries, matching an issuer across one trailing slash", () => {
		const raw = JSON.stringify([{ issuer: "https://a.test/", client_id: "a", client_secret: "s" }]);
		expect(operatorClientFor("https://a.test", raw)).toEqual({ issuer: "https://a.test/", client_id: "a", client_secret: "s" });
	});

	it("treats a value that is not a JSON array of issuer and client_id as none", () => {
		expect(operatorClients("{not json")).toEqual([]);
		expect(operatorClients(JSON.stringify({ issuer: "x", client_id: "y" }))).toEqual([]);
		expect(operatorClients(JSON.stringify([{ issuer: "x" }]))).toEqual([]);
	});
});
