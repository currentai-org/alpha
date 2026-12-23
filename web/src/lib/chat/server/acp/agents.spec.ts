import { afterEach, describe, expect, it, vi } from "vitest";

// As the real config does: "" for a name it does not declare, never undefined.
const cfg = vi.hoisted(() => ({ ACP_AGENTS: "" }) as Record<string, string>);
vi.mock("$lib/chat/server/config", () => ({ config: new Proxy(cfg, { get: (target, name: string) => target[name] ?? "" }) }));

import { configuredAgents, parseAgents } from "./agents";

afterEach(() => vi.unstubAllEnvs());

const env = (name: string) => ({ TOKEN: "s3cret", BLANK: " " })[name];
const parse = (...entries: unknown[]) => parseAgents(JSON.stringify(entries), env);
const remote = { name: "helper", url: "wss://agent.example.org/acp" };
const local = { name: "coder", command: "coder", args: ["acp"], cwd: "/work" };

describe("ACP_AGENTS", () => {
	it("reads an agent on the network and one started here", () => {
		expect(parse({ ...remote, title: "Helper", headers: { Authorization: "TOKEN" } }, { ...local, env: { API_KEY: "TOKEN" } })).toEqual([
			{ kind: "remote", name: "helper", title: "Helper", cwd: "/", url: "wss://agent.example.org/acp", headers: { Authorization: "s3cret" } },
			{ kind: "local", name: "coder", title: "coder", cwd: "/work", command: "coder", args: ["acp"], env: { API_KEY: "s3cret" } },
		]);
	});

	it.each([
		["a secret written in the list", { ...remote, headers: { Authorization: "Bearer abc" } }],
		["a secret whose variable is unset", { ...remote, headers: { Authorization: "BLANK" } }],
		["plain http to a public host", { ...remote, url: "http://agent.example.org/acp" }],
		["credentials in the address", { ...remote, url: "https://user:pass@agent.example.org/acp" }],
		["a scheme that is not the web's", { ...remote, url: "file:///etc/passwd" }],
		["both an address and a command", { ...remote, ...local }],
		["neither", { name: "helper" }],
		["a local agent with no folder", { ...local, cwd: undefined }],
		["a relative folder", { ...local, cwd: "work" }],
		["arguments given as one string", { ...local, args: "acp" }],
	])("drops %s and keeps the rest", (_, entry) => {
		expect(parse(entry, { ...local, name: "good" }).map((a) => a.name)).toEqual(["good"]);
	});

	it("keeps the first of two agents with one name", () => {
		expect(parse(remote, { ...local, name: "helper" }).map((a) => a.kind)).toEqual(["remote"]);
	});

	it.each([undefined, "", "not json", "{}"])("offers nothing for %s", (raw) => {
		expect(parseAgents(raw, env)).toEqual([]);
	});

	it("finds a secret in a variable only the operator knows the name of", () => {
		cfg.ACP_AGENTS = JSON.stringify([{ ...remote, headers: { Authorization: "MY_OWN_AGENT_TOKEN" } }]);
		vi.stubEnv("MY_OWN_AGENT_TOKEN", "Bearer abc");
		expect(configuredAgents()).toMatchObject([{ headers: { Authorization: "Bearer abc" } }]);
	});
});
