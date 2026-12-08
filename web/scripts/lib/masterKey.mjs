// The one-shot master-key service of deploy/compose.yaml and selfhost/compose.yaml seals the stack's files
// from the first start. It runs deploy/master-key.mjs as root on every start: it writes an age post-quantum
// identity to /keys/master.json the first time and never overwrites it. /keys is the stack's keys/ directory on the
// host, a bind mount, so `docker compose down -v` leaves it and backup.sh never copies it into a backup
// beside the files it seals. Web's start (scripts/serve.mjs) and the worker (scripts/worker.ts) then take
// it from there, unless .env names its own master. The log names the key by its kid and a sha256 prefix
// of its public recipient, never the identity.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { identityToRecipient } from "age-encryption";

export const MASTER_KEY_FILE = "/keys/master.json";

/**
 * Sets CUSTODIAL_MASTER_IDENTITIES and CUSTODIAL_MASTER_ACTIVE in `env` from the key file, unless .env
 * already names a master, and turns sealing on unless CUSTODIAL_SEAL_WRITES is set. `read` is for tests.
 * @param {Record<string, string | undefined>} env
 * @param {(msg: string) => void} log
 * @param {{ read?: (path: string) => string }} [io]
 */
export async function adoptMasterKey(env, log, io = {}) {
	if (env.CUSTODIAL_MASTER_IDENTITIES?.trim() || env.CUSTODIAL_MASTER_KMS_KEYS?.trim()) return;
	const read = io.read ?? ((path) => readFileSync(path, "utf8"));
	let raw = "";
	try {
		raw = read(MASTER_KEY_FILE);
	} catch {
		return; // No keys/ mount, or no key written: files stay unsealed, as before.
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		log(`master key: ${MASTER_KEY_FILE} is not JSON; sealing stays off`);
		return;
	}
	const identity = parsed?.identities?.[parsed?.active];
	if (typeof identity !== "string" || !identity.startsWith("AGE-SECRET-KEY-")) {
		log(`master key: ${MASTER_KEY_FILE} names no identity for its active kid; sealing stays off`);
		return;
	}
	env.CUSTODIAL_MASTER_IDENTITIES = JSON.stringify(parsed.identities);
	env.CUSTODIAL_MASTER_ACTIVE ||= parsed.active;
	env.CUSTODIAL_SEAL_WRITES ||= "true";
	log(`master key: kid ${parsed.active} from ${MASTER_KEY_FILE} (recipient sha256 ${await print(identity)}), sealing ${env.CUSTODIAL_SEAL_WRITES === "true" ? "on" : "off"}`);
}

async function print(identity) {
	return createHash("sha256").update(await identityToRecipient(identity)).digest("hex").slice(0, 12);
}
