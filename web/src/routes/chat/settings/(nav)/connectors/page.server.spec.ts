import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Settings → Connectors exists only where the `mcp-servers` flag is on for the account, the
// same read the turn makes, and lists what a turn would offer: each server, its tools, which ones can
// change something, and the person's saved choice for each.
const flag = vi.hoisted(() => ({ on: false, google: false }));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (key: string, fallback: () => boolean) =>
		key === "mcp-servers" ? flag.on : key === "google-connector" ? flag.google : fallback(),
	ensureFlagsPolled: async () => {},
}));
vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const findOne = vi.hoisted(() =>
	vi.fn(async (): Promise<{ mcpToolPolicies: Record<string, string> }> => ({ mcpToolPolicies: { stub__set_setting: "allow" } }))
);
vi.mock("$lib/chat/server/database", () => ({ collections: { settings: { findOne } } }));
// The stub server is listed for a request that carries its fault; the fault gate itself is
// faultInjection.spec.ts's.
vi.mock("$lib/chat/server/textGeneration/faultInjection", () => ({
	resolveFaultInjection: async () => "mcp_stub_server",
}));

// A person's own servers. The store is faked; its userId scoping is in the query itself.
const store = vi.hoisted(() => ({
	rows: [] as {
		id: string;
		userId: string;
		name: string;
		url: string;
		credential: string | null;
		authKind?: "bearer" | "oauth";
		oauthState?: string | null;
		needsReconnect?: boolean;
		createdAt: Date;
	}[],
	created: [] as { userId: string; name: string; url: string; credential: string | null }[],
	deleted: [] as [string, string][],
}));
vi.mock("$lib/chat/server/db/userMcpServers", () => ({
	listUserMcpServers: async (userId: string) => store.rows.filter((r) => r.userId === userId),
	createUserMcpServer: async (input: (typeof store.created)[number]) => {
		store.created.push(input);
		return { ...input, id: "new", createdAt: new Date(0) };
	},
	deleteUserMcpServer: async (userId: string, id: string) => {
		store.deleted.push([userId, id]);
		return store.rows.some((r) => r.userId === userId && r.id === id);
	},
}));
const cfg = vi.hoisted((): Record<string, string | undefined> => ({ BETTER_AUTH_SECRET: "page-test-secret" }));
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
// No operator servers: this page's own servers are what it lists (operatorServerList.spec.ts covers the stored list).
vi.mock("$lib/chat/server/mcp/operatorServerList", () => ({
	readOperatorServerList: async () => ({ servers: [], editedBy: "", editedAt: "" }),
}));
// Whether an added URL runs the MCP authorization flow. The probe itself is oauthConnect.spec.ts's.
const oauthProbe = vi.hoisted(() => ({ uses: false, asked: [] as string[] }));
vi.mock("$lib/chat/server/mcp/oauthConnect", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/mcp/oauthConnect")>()),
	serverUsesOAuth: async (url: string) => {
		oauthProbe.asked.push(url);
		return oauthProbe.uses;
	},
}));

// A person's Google connection. The store is faked; the turn's token exchange is
// connectors/google.spec.ts's, so the server it would add is left out here.
const FULL_GRANT = "openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly";
const google = vi.hoisted(() => ({ rows: new Map<string, { email: string; scopes: string }>(), deleted: [] as string[] }));
vi.mock("$lib/chat/server/db/userGoogleConnections", () => ({
	getUserGoogleConnection: async (userId: string) => google.rows.get(userId) ?? null,
	deleteUserGoogleConnection: async (userId: string) => {
		google.deleted.push(userId);
		return google.rows.delete(userId);
	},
}));
vi.mock("$lib/chat/server/connectors/google", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/connectors/google")>()),
	googleServerFor: async () => null,
}));

// The conversation's sandbox, offered to a signed-in person where their turns get it. A stand-in that lists
// run_code, so the page can show its choice; which accounts get the sandbox is sandboxServer.spec.ts's.
const sandbox = vi.hoisted(() => ({ on: false }));
vi.mock("$lib/chat/server/mcp/sandboxServer", async (importOriginal) => {
	const real = await importOriginal<typeof import("$lib/chat/server/mcp/sandboxServer")>();
	const { stubSandboxServer } = await import("$lib/chat/server/mcp/e2eStub");
	return { ...real, sandboxServerFor: () => (sandbox.on ? stubSandboxServer(real.SANDBOX_SERVER_NAME) : undefined) };
});

const { load, actions } = await import("./+page.server");
const { resetServerToolsCache } = await import("$lib/chat/server/mcp/serverTools");

type LoadEvent = Parameters<typeof load>[0];
const event = () =>
	({
		locals: { sessionId: "guest-session" },
		request: new Request("https://develop.aipotluck.org/chat/settings/connectors"),
	}) as unknown as LoadEvent;

afterEach(() => {
	resetServerToolsCache();
	findOne.mockClear();
});

describe("Settings → Connectors load", () => {
	it("is a 404 with mcp-servers off, and reads no settings", async () => {
		flag.on = false;
		await expect(load(event())).rejects.toMatchObject({ status: 404 });
		expect(findOne).not.toHaveBeenCalled();
	});

	it("with mcp-servers on, lists each tool marked read-only or not, with the visitor's saved choices", async () => {
		flag.on = true;
		const data = (await load(event())) as {
			servers: { name: string; host: string; tools: { fnName: string; readOnly: boolean; runsWithoutAsking: boolean }[] }[];
			policies: Record<string, string>;
		};
		expect(data.servers.map((s) => [s.name, s.host])).toEqual([["stub", "mcp-stub.e2e.invalid"]]);
		expect(Object.fromEntries(data.servers[0].tools.map((t) => [t.fnName, t.readOnly]))).toEqual({
			stub__get_setting: true,
			stub__set_setting: false,
			stub__get_admin_lock: true,
		});
		expect(Object.fromEntries(data.servers[0].tools.map((t) => [t.fnName, t.runsWithoutAsking]))).toEqual({
			stub__get_setting: true,
			stub__set_setting: false,
			stub__get_admin_lock: true,
		});
		expect(data.policies).toEqual({ stub__set_setting: "allow" });
		// A guest's choices are read by session, like the rest of their settings.
		expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "guest-session" }));
	});

	it("lists the sandbox's tools where the person's turns get it, each allowed unless they chose otherwise", async () => {
		flag.on = true;
		sandbox.on = true;
		try {
			findOne.mockResolvedValueOnce({ mcpToolPolicies: { stub__set_setting: "allow" } });
			const allowed = (await load(event())) as { servers: { name: string; tools: { fnName: string }[] }[]; policies: Record<string, string> };
			expect(allowed.servers.map((s) => s.name)).toEqual(["sandbox", "stub"]);
			expect(allowed.servers[0].tools.map((t) => t.fnName)).toContain("sandbox__run_code");
			expect(allowed.policies.sandbox__run_code, "the default a turn applies").toBe("allow");

			// Set to ask first (on this page, or by a card's choice changed back), the page shows that.
			findOne.mockResolvedValueOnce({ mcpToolPolicies: { sandbox__run_code: "ask" } });
			const asked = (await load(event())) as { policies: Record<string, string> };
			expect(asked.policies.sandbox__run_code).toBe("ask");
		} finally {
			sandbox.on = false;
		}
	});
});

type ActionEvent = Parameters<NonNullable<typeof actions.add>>[0];
const SIGNED_IN = { user: { _id: { toString: () => "acct-1" } }, sessionId: "s1" };
const post = (locals: object, fields: Record<string, string>) => {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	return {
		locals,
		request: new Request("https://develop.aipotluck.org/chat/settings/connectors?/add", { method: "POST", body }),
	} as unknown as ActionEvent;
};

describe("adding and removing a server of your own", () => {
	afterEach(() => {
		store.rows = [];
		store.created = [];
		store.deleted = [];
		oauthProbe.uses = false;
		oauthProbe.asked = [];
	});

	it("stores a tokenless server that runs the sign-in flow as an OAuth server and sends the person to connect it", async () => {
		flag.on = true;
		oauthProbe.uses = true;
		await expect(actions.add(post(SIGNED_IN, { name: "notes", url: "https://notes.example.com/mcp" }))).rejects.toMatchObject({
			status: 303,
			location: "/chat/api/connectors/mcp/new/connect",
		});
		expect(store.created).toEqual([
			{ userId: "acct-1", name: "notes", url: "https://notes.example.com/mcp", credential: null, authKind: "oauth" },
		]);
	});

	it("keeps a tokenless server that has no sign-in flow as a plain server, with no redirect", async () => {
		flag.on = true;
		const res = await actions.add(post(SIGNED_IN, { name: "notes", url: "https://notes.example.com/mcp" }));
		expect(res).toEqual({ added: "notes" });
		expect(oauthProbe.asked).toEqual(["https://notes.example.com/mcp"]);
		expect(store.created[0]).toMatchObject({ credential: null });
		expect(store.created[0]).not.toHaveProperty("authKind");
	});

	it("never probes for a sign-in flow when the person gave a token", async () => {
		flag.on = true;
		oauthProbe.uses = true;
		const res = await actions.add(post(SIGNED_IN, { name: "notes", url: "https://notes.example.com/mcp", token: "tok_secret_123" }));
		expect(res).toEqual({ added: "notes" });
		expect(oauthProbe.asked).toEqual([]);
	});

	it("refuses a guest, and stores nothing", async () => {
		flag.on = true;
		const res = await actions.add(post({ sessionId: "guest" }, { name: "notes", url: "https://notes.example.com/mcp" }));
		expect(res).toMatchObject({ status: 401 });
		expect(store.created).toEqual([]);
	});

	it("stores the server under the signed-in account with its token sealed, never in the clear", async () => {
		flag.on = true;
		const res = await actions.add(
			post(SIGNED_IN, { name: "Notes", url: "https://notes.example.com/mcp", token: "tok_secret_123" })
		);
		expect(res).toEqual({ added: "notes" });
		expect(store.created).toHaveLength(1);
		expect(store.created[0]).toMatchObject({ userId: "acct-1", name: "notes", url: "https://notes.example.com/mcp" });
		expect(store.created[0].credential).toMatch(/^v1\./);
		expect(store.created[0].credential).not.toContain("tok_secret_123");
	});

	it("refuses a bad address without echoing the token back", async () => {
		flag.on = true;
		const res = await actions.add(post(SIGNED_IN, { name: "notes", url: "http://notes.example.com", token: "tok_secret_123" }));
		expect(res).toMatchObject({ status: 400 });
		expect(JSON.stringify(res)).not.toContain("tok_secret_123");
		expect(store.created).toEqual([]);
	});

	it("removes by the signed-in account and id, so another account's id removes nothing", async () => {
		flag.on = true;
		store.rows = [{ id: "theirs", userId: "acct-2", name: "x", url: "https://x.example.com/mcp", credential: null, createdAt: new Date(0) }];
		const res = await actions.remove(post(SIGNED_IN, { id: "theirs" }));
		expect(store.deleted).toEqual([["acct-1", "theirs"]]);
		expect(res).toMatchObject({ status: 404 });
	});

	it("lists the person's server as theirs to remove, beside the operator's", async () => {
		flag.on = true;
		store.rows = [{ id: "r1", userId: "acct-1", name: "mine", url: "https://mcp-stub.e2e.invalid/mcp", credential: null, createdAt: new Date(0) }];
		const data = (await load({ ...event(), locals: SIGNED_IN } as unknown as LoadEvent)) as {
			signedIn: boolean;
			servers: { name: string; ownId: string | null; tools: unknown[] }[];
		};
		expect(data.signedIn).toBe(true);
		expect(data.servers.map((s) => [s.name, s.ownId])).toEqual([["mine", "r1"]]);
		expect(data.servers[0].tools.length).toBe(3);
	});
});

describe("Connect and Reconnect on a server that has you sign in", () => {
	afterEach(() => {
		store.rows = [];
	});
	const oauthRow = async (state: object | null, needsReconnect: boolean) => {
		const { sealOAuthState } = await import("$lib/chat/server/mcp/oauthProvider");
		return {
			id: "o1",
			userId: "acct-1",
			name: "notes",
			url: "https://notes.example.com/mcp",
			credential: null,
			authKind: "oauth" as const,
			oauthState: state ? sealOAuthState(state, "page-test-secret") : null,
			needsReconnect,
			createdAt: new Date(0),
		};
	};
	const loadSignedIn = async () =>
		(await load({ ...event(), locals: SIGNED_IN } as unknown as LoadEvent)) as {
			servers: { name: string; ownId: string | null; signIn: string | null; tools: unknown[] }[];
		};

	it("lists a server not yet signed in to with Connect, though a turn cannot reach it", async () => {
		flag.on = true;
		store.rows = [await oauthRow(null, false)];
		const notes = (await loadSignedIn()).servers.find((s) => s.name === "notes");
		expect(notes).toMatchObject({ ownId: "o1", signIn: "connect", tools: [] });
	});

	it("still offers Connect, not Reconnect, to a server never signed in to that a turn marked", async () => {
		flag.on = true;
		store.rows = [await oauthRow(null, true)];
		expect((await loadSignedIn()).servers.find((s) => s.name === "notes")?.signIn).toBe("connect");
	});

	it("offers Reconnect once a signed-in server's sign-in stopped working", async () => {
		flag.on = true;
		store.rows = [await oauthRow({ tokens: { access_token: "fake-access", token_type: "Bearer" } }, true)];
		expect((await loadSignedIn()).servers.find((s) => s.name === "notes")).toMatchObject({ ownId: "o1", signIn: "reconnect" });
	});

	it("offers neither to an operator's server or a token server", async () => {
		flag.on = true;
		store.rows = [{ id: "r1", userId: "acct-1", name: "mine", url: "https://mcp-stub.e2e.invalid/mcp", credential: null, createdAt: new Date(0) }];
		expect((await loadSignedIn()).servers.map((s) => s.signIn)).toEqual([null]);
	});
});

describe("Connect Google on Settings → Connectors", () => {
	beforeEach(() => {
		flag.on = false;
		flag.google = false;
		google.rows.clear();
		google.deleted = [];
	});

	it("opens with only google-connector on, without listing or offering the general servers", async () => {
		flag.google = true;
		const data = (await load(event())) as { mcpServers: boolean; servers: unknown[]; google: unknown };
		expect(data.mcpServers).toBe(false);
		expect(data.servers).toEqual([]);
		// The operator has not set the client or the Picker's key up in this test's config, so the page says
		// Google is unavailable and offers no Choose Drive files.
		expect(data.google).toEqual({ available: false, email: null, driveMissing: false, driveReads: false, driveWhole: false, picker: false });
	});

	it("offers a reconnect for Drive to a connection granted before Drive where the Picker is set up, and keeps it connected", async () => {
		flag.google = true;
		cfg.GOOGLE_CONNECT_CLIENT_ID = "123-abc.apps.googleusercontent.com";
		cfg.GOOGLE_PICKER_API_KEY = "picker-key";
		try {
			google.rows.set("acct-1", {
				email: "me@example.org",
				scopes: "openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly",
			});
			const signedIn = { ...event(), locals: SIGNED_IN } as unknown as LoadEvent;
			type G = { google: { email: string | null; driveMissing: boolean; driveReads: boolean } };
			expect(((await load(signedIn)) as G).google).toMatchObject({ email: "me@example.org", driveMissing: true, driveReads: false });
			google.rows.set("acct-1", { email: "me@example.org", scopes: FULL_GRANT });
			// A grant from before the Picker reads the whole Drive, and Settings says so.
			expect(((await load(signedIn)) as G).google).toMatchObject({ driveMissing: false, driveReads: true, driveWhole: true });
			google.rows.set("acct-1", {
				email: "me@example.org",
				scopes: "openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.file",
			});
			expect(((await load(signedIn)) as G).google).toMatchObject({ driveMissing: false, driveReads: true, driveWhole: false });
		} finally {
			delete cfg.GOOGLE_CONNECT_CLIENT_ID;
			delete cfg.GOOGLE_PICKER_API_KEY;
		}
	});

	it("without the Picker, offers no Drive reconnect and promises no Drive reads to a drive.file grant", async () => {
		flag.google = true;
		google.rows.set("acct-1", {
			email: "me@example.org",
			scopes: "openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.file",
		});
		const signedIn = { ...event(), locals: SIGNED_IN } as unknown as LoadEvent;
		const g = ((await load(signedIn)) as { google: { driveMissing: boolean; driveReads: boolean } }).google;
		expect(g).toMatchObject({ driveMissing: false, driveReads: false });
	});

	it("shows the connected account's Google email, and only theirs", async () => {
		flag.google = true;
		google.rows.set("acct-2", { email: "someone-else@example.org", scopes: FULL_GRANT });
		const signedIn = { ...event(), locals: SIGNED_IN } as unknown as LoadEvent;
		expect(((await load(signedIn)) as { google: { email: string | null } }).google.email).toBeNull();
		google.rows.set("acct-1", { email: "me@example.org", scopes: FULL_GRANT });
		expect(((await load(signedIn)) as { google: { email: string | null } }).google.email).toBe("me@example.org");
	});

	it("says nothing about Google while its flag is off (null, not a disconnected state)", async () => {
		flag.on = true;
		expect(((await load(event())) as { google: unknown }).google).toBeNull();
	});

	it("Disconnect removes the signed-in account's connection and no other, and refuses a guest", async () => {
		flag.google = true;
		google.rows.set("acct-1", { email: "me@example.org", scopes: FULL_GRANT });
		google.rows.set("acct-2", { email: "someone-else@example.org", scopes: FULL_GRANT });
		expect(await actions.disconnectGoogle(post({ sessionId: "guest" }, {}))).toMatchObject({ status: 401 });
		expect(google.deleted).toEqual([]);
		expect(await actions.disconnectGoogle(post(SIGNED_IN, {}))).toEqual({ googleDisconnected: true });
		expect(google.deleted).toEqual(["acct-1"]);
		expect([...google.rows.keys()]).toEqual(["acct-2"]);
	});

	it("Disconnect is a 404 while the flag is off", async () => {
		await expect(actions.disconnectGoogle(post(SIGNED_IN, {}))).rejects.toMatchObject({ status: 404 });
	});

	it("keeps the name google for Connect Google: a server of your own cannot take it", async () => {
		flag.on = true;
		const res = await actions.add(post(SIGNED_IN, { name: "google", url: "https://notes.example.com/mcp" }));
		expect(res).toMatchObject({ status: 400 });
		expect(store.created).toEqual([]);
	});
});
