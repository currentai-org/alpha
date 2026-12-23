import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ env: "", selfHost: false, flags: new Set<string>(), screened: false }));
vi.mock("$lib/chat/server/deployEnv", async (original) => ({ ...(await original<object>()), deployEnv: () => state.env }));
vi.mock("$lib/chat/server/edition", async (original) => ({ ...(await original<object>()), selfHostEdition: () => state.selfHost }));
vi.mock("$lib/chat/server/flags", async (original) => ({ ...(await original<object>()), flagEnabledOr: (key: string) => state.flags.has(key) }));
vi.mock("$lib/chat/server/moderation", async (original) => ({ ...(await original<object>()), outputModerationRequested: () => state.screened }));

import { acpAgentsEnabled, localAgentsAllowed, mayUseLocalAgents } from "./gate";
import { openTransport } from "./transports";

const as = (role?: string) => ({ user: { _id: "u1", role } }) as unknown as App.Locals;

beforeEach(() => Object.assign(state, { env: "", selfHost: false, flags: new Set(["acp-agents", "acp-local-agents"]), screened: false }));

describe("starting an agent on this server", () => {
	it.each(["production", "preview"])("never happens on a hosted %s deployment, even with the flag on and an admin asking", (env) => {
		state.env = env;
		expect(localAgentsAllowed()).toBe(false);
		expect(mayUseLocalAgents(as("admin"))).toBe(false);
		expect(() => openTransport({ kind: "local", name: "x", title: "x", cwd: "/", command: "true", args: [], env: {} })).toThrow(/does not start local agents/);
	});

	it("needs its own flag", () => {
		state.flags.delete("acp-local-agents");
		expect(localAgentsAllowed()).toBe(false);
	});

	it("is for admins only", () => {
		expect(mayUseLocalAgents(as("admin"))).toBe(true);
		expect(mayUseLocalAgents(as("user"))).toBe(false);
		expect(mayUseLocalAgents(as())).toBe(false);
	});

	it("is possible on a self-host in production mode", () => {
		Object.assign(state, { env: "production", selfHost: true });
		expect(localAgentsAllowed()).toBe(true);
	});
});

describe("the Agents page", () => {
	it("is off without its flag, and off where every answer must be screened first", () => {
		expect(acpAgentsEnabled()).toBe(true);
		state.screened = true;
		expect(acpAgentsEnabled()).toBe(false);
		Object.assign(state, { screened: false, flags: new Set() });
		expect(acpAgentsEnabled()).toBe(false);
	});
});
