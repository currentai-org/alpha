import assert from "node:assert/strict";
import { test } from "node:test";
import { serverEnvironment } from "./environment.mjs";

const env = (over = {}) =>
	serverEnvironment({ system: {}, origin: "http://127.0.0.1:4100", filesDir: "/data/files", installSecret: "secret", model: undefined, modelKey: null, ...over });
const service = { kind: "service", baseUrl: "https://api.example/v1", model: "a", models: ["a", "b"] };

test("nothing the person set for other programs reaches Alpha, except what the system needs", () => {
	const system = {
		DATABASE_URL: "postgres://elsewhere", OPENAI_API_KEY: "sk-theirs", HF_TOKEN: "hf", DEPLOY_ENV: "production",
		ALPHA_FLAGS: "accounts", NODE_OPTIONS: "--inspect", PATH: "/usr/bin", HTTPS_PROXY: "http://proxy", SystemRoot: "C:\\Windows",
	};
	const got = env({ system });
	assert.equal(got.OPENAI_API_KEY, "none");
	assert(!got.DATABASE_URL.includes("elsewhere"));
	for (const name of ["HF_TOKEN", "DEPLOY_ENV", "NODE_OPTIONS"]) assert(!(name in got), name);
	assert(!got.ALPHA_FLAGS.split(",").includes("accounts"));
	assert.deepEqual([got.PATH, got.HTTPS_PROXY, got.SystemRoot], ["/usr/bin", "http://proxy", "C:\\Windows"]);
});

test("signing in and sharing with others are off", () => {
	const off = env().ALPHA_FLAGS.split(",");
	assert(off.includes("-accounts") && off.includes("-share-links"));
	assert.equal(env().AUTOMATIC_LOGIN, "false");
});

test("the server's secrets come from this install's, differ by use, and never hold it", () => {
	const one = env();
	const other = env({ installSecret: "another" });
	assert.equal(env().BETTER_AUTH_SECRET, one.BETTER_AUTH_SECRET);
	assert.notEqual(one.BETTER_AUTH_SECRET, other.BETTER_AUTH_SECRET);
	assert.notEqual(one.BETTER_AUTH_SECRET, one.CONTRIBUTION_IP_PEPPER);
	assert(!Object.values(one).includes("secret"));
});

test("only the chosen service and models are offered", () => {
	const got = env({ model: service, modelKey: "key" });
	assert.deepEqual([got.OPENAI_BASE_URL, got.OPENAI_API_KEY, got.MODEL_ALLOWLIST], ["https://api.example/v1", "key", "a,b"]);
	assert(!("LOCAL_MODEL_ALIAS" in got));
});

test("a key is not handed on when no model has been chosen", () => {
	assert.equal(env({ modelKey: "key" }).OPENAI_API_KEY, "none");
});

test("a model Alpha downloaded gets the prompt and patience of one on this computer", () => {
	const got = env({ model: { kind: "builtin", baseUrl: "http://127.0.0.1:4200/v1", model: "qwen3.5-2b", models: ["qwen3.5-2b"] }, modelKey: "of-this-start" });
	assert.deepEqual([got.LOCAL_MODEL_ALIAS, got.OPENAI_API_KEY], ["qwen3.5-2b", "of-this-start"]);
});

test("plugins' UIs come with an address of their own, or not at all", () => {
	const sandboxOrigin = "http://localhost:4100";
	const on = env({ sandboxOrigin, pluginUis: true });
	assert.equal(on.MCP_APPS_SANDBOX_ORIGIN, sandboxOrigin);
	assert(on.ALPHA_FLAGS.split(",").includes("+mcp-app-pills"));
	const off = env({ sandboxOrigin, pluginUis: false });
	assert(!("MCP_APPS_SANDBOX_ORIGIN" in off) && !off.ALPHA_FLAGS.includes("mcp-app-pills"));
});
