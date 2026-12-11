import { describe, it, expect, vi, beforeEach } from "vitest";

// The no-data demo (demo.ts): ALPHA_DEMO turns it on, and with it on no sign-in is offered, Better
// Auth refuses every POST, and temporary chats are swept after an hour instead of a day.
const cfg: Record<string, string> = {};
vi.mock("$lib/chat/server/config", () => ({ config: cfg }));
vi.mock("$lib/chat/server/flags", () => ({
	flagEnabledOr: (_key: string, fallback: () => boolean) => fallback(),
	ensureFlagsPolled: async () => {},
}));
const authHandler = vi.fn(async () => new Response("ok"));
vi.mock("$lib/chat/server/betterAuth", () => ({ getAuth: () => ({}) }));
vi.mock("better-auth/svelte-kit", () => ({ toSvelteKitHandler: () => authHandler }));
vi.mock("$lib/chat/server/workspacesGate", () => ({ workspaceOrgCreationEnabled: () => true }));

const { demoMode } = await import("./demo");
const { DEMO_TEMPORARY_IDLE_MS, TEMPORARY_IDLE_MS, temporaryIdleMs } = await import("./temporaryChat");
const { loginEnabled, OIDConfig } = await import("./oidcConfig");
const authRoute = await import("../../../routes/chat/api/auth/[...all]/+server");

function authEvent(method: string) {
	const url = new URL("https://demo.example/api/auth/sign-up/email");
	return { url, request: new Request(url, { method }) } as unknown as Parameters<typeof authRoute.POST>[0];
}

beforeEach(() => {
	for (const k of Object.keys(cfg)) delete cfg[k];
	authHandler.mockClear();
});

describe("ALPHA_DEMO turns on the no-data demo", () => {
	it("is on only for the value true, case and space ignored", () => {
		for (const [raw, on] of [
			[undefined, false],
			["", false],
			["false", false],
			["1", false],
			["true", true],
			[" TRUE ", true],
		] as const) {
			if (raw === undefined) delete cfg.ALPHA_DEMO;
			else cfg.ALPHA_DEMO = raw;
			expect(demoMode(), String(raw)).toBe(on);
		}
	});
});

describe("the demo offers no sign-in", () => {
	it("loginEnabled is false in the demo even with an OIDC client configured", () => {
		Reflect.set(OIDConfig, "CLIENT_ID", "client");
		expect(loginEnabled()).toBe(true);
		cfg.ALPHA_DEMO = "true";
		expect(loginEnabled()).toBe(false);
	});

	it("Better Auth refuses a POST in the demo and still answers a GET", async () => {
		cfg.ALPHA_DEMO = "true";
		await expect(authRoute.POST(authEvent("POST"))).rejects.toMatchObject({ status: 404 });
		expect(authHandler).not.toHaveBeenCalled();
		await authRoute.GET(authEvent("GET"));
		expect(authHandler).toHaveBeenCalledOnce();
	});

	it("Better Auth takes a POST outside the demo", async () => {
		await authRoute.POST(authEvent("POST"));
		expect(authHandler).toHaveBeenCalledOnce();
	});
});

describe("the demo sweeps temporary chats after an hour", () => {
	it("uses the hour in the demo and the day otherwise", () => {
		expect(temporaryIdleMs()).toBe(TEMPORARY_IDLE_MS);
		cfg.ALPHA_DEMO = "true";
		expect(temporaryIdleMs()).toBe(DEMO_TEMPORARY_IDLE_MS);
		expect(DEMO_TEMPORARY_IDLE_MS).toBe(60 * 60 * 1000);
	});
});
