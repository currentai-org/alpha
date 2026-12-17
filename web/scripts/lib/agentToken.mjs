// The compose files' agent profile: agent-init leaves the sandbox service's signing key in the agent-token
// volume, readable only by web's user. Web's start (scripts/serve.mjs) and the worker (scripts/worker.ts) both
// take it from there as AGENT_SERVICE_KEY and mint a token good for minutes for each call (agentService.ts), so
// a long task's turn on the worker reaches the same agent service as a browser's. The volume outlives the
// profile, so the key is taken only while an `agent` host resolves on the network. The log names the key by a
// sha256 prefix, never its value.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";

export const AGENT_KEY_FILE = "/agent-token/key";

/**
 * Sets AGENT_SERVICE_KEY and SANDBOX_URL in `env` from the agent-token volume, unless the operator set
 * AGENT_SERVICE_TOKEN or AGENT_SERVICE_KEY. `resolve` and `read` are for tests.
 * @param {Record<string, string | undefined>} env
 * @param {(msg: string) => void} log
 * @param {{ read?: (path: string) => string; resolve?: (host: string) => Promise<unknown> }} [io]
 */
export async function adoptAgentToken(env, log, io = {}) {
	if (env.AGENT_SERVICE_TOKEN || env.AGENT_SERVICE_KEY) return;
	const read = io.read ?? ((path) => readFileSync(path, "utf8"));
	const resolve = io.resolve ?? lookup;
	let key = "";
	try {
		key = read(AGENT_KEY_FILE).trim();
	} catch {
		// No agent profile volume: nothing to adopt.
	}
	if (!key) return;
	const reachable = await resolve("agent").then(
		() => true,
		() => false
	);
	if (!reachable) {
		log(`agent mode off: ${AGENT_KEY_FILE} is set but no agent host resolves`);
		return;
	}
	env.AGENT_SERVICE_KEY = key;
	env.SANDBOX_URL ||= "http://agent:8731";
	const print = createHash("sha256").update(key).digest("hex").slice(0, 12);
	log(`agent mode: signing key from ${AGENT_KEY_FILE} (sha256 ${print}), SANDBOX_URL=${env.SANDBOX_URL}`);
}
