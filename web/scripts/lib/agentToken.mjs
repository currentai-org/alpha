// The compose files' agent profile: agent-init leaves agent-service's token in the agent-token volume.
// Web's start (scripts/serve.mjs) and the worker (scripts/worker.ts) both take it from there, so a long
// task's turn on the worker reaches the same agent service as a browser's. The volume outlives the profile,
// so the token is taken only while an `agent` host resolves on the network. The log names the token by a
// sha256 prefix, never its value.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";

export const AGENT_TOKEN_FILE = "/agent-token/token";

/**
 * Sets AGENT_SERVICE_TOKEN and AGENT_SERVICE_URL in `env` from the agent-token volume, unless the token
 * is already set. `resolve` and `read` are for tests.
 * @param {Record<string, string | undefined>} env
 * @param {(msg: string) => void} log
 * @param {{ read?: (path: string) => string; resolve?: (host: string) => Promise<unknown> }} [io]
 */
export async function adoptAgentToken(env, log, io = {}) {
	if (env.AGENT_SERVICE_TOKEN) return;
	const read = io.read ?? ((path) => readFileSync(path, "utf8"));
	const resolve = io.resolve ?? lookup;
	let token = "";
	try {
		token = read(AGENT_TOKEN_FILE).trim();
	} catch {
		// No agent profile volume: nothing to adopt.
	}
	if (!token) return;
	const reachable = await resolve("agent").then(
		() => true,
		() => false
	);
	if (!reachable) {
		log(`agent mode off: ${AGENT_TOKEN_FILE} is set but no agent host resolves`);
		return;
	}
	env.AGENT_SERVICE_TOKEN = token;
	env.AGENT_SERVICE_URL ||= "http://agent:8731";
	const print = createHash("sha256").update(token).digest("hex").slice(0, 12);
	log(`agent mode: token from ${AGENT_TOKEN_FILE} (sha256 ${print}), AGENT_SERVICE_URL=${env.AGENT_SERVICE_URL}`);
}
