import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { logger } from "$lib/chat/server/logger";
import { getDb } from "./client";
import { ipPepper } from "./schema";
import { configuredPepper, useStoredPepper } from "./ipHash";

// A self-host whose .env predates CONTRIBUTION_IP_PEPPER would otherwise run with every per-address
// cap off (ipHash.ts fails open with no pepper). So, off Vercel and only when the env var is unset,
// the server generates a pepper once, keeps it in Postgres and uses it. Every web process sharing the
// database reads the same row: the insert does nothing when a row exists, so two processes booting
// together agree on whichever insert landed first.
//
// The cost: the key now sits beside the hashes it keys, so a dump of the database lets someone test
// guessed addresses against them. The boot log says so and points at the .env line that avoids it.
// A Vercel deployment never takes this path: with the pepper unset it refuses to start.

export type PepperSource = "env" | "stored";

/** True on a Vercel deployment, read as keepalive.ts reads it: Vercel sets VERCEL in every build and
 *  function, and a self-host image never does. */
export function onVercel(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.VERCEL);
}

let loaded: PepperSource | null = null;

/**
 * Makes sure ipHash.ts has a pepper. Called at boot, and again from the process keepalive until it
 * succeeds, so a database that was not up yet at boot only delays the caps. Throws on Vercel when
 * CONTRIBUTION_IP_PEPPER is unset.
 */
export async function ensureIpPepper(env: NodeJS.ProcessEnv = process.env): Promise<PepperSource> {
	if (loaded) return loaded;
	if (configuredPepper()) return (loaded = "env");
	if (onVercel(env)) {
		throw new Error(
			"CONTRIBUTION_IP_PEPPER is unset on a Vercel deployment. Set it (openssl rand -hex 32): a hosted deployment never falls back to a pepper stored in its database."
		);
	}
	const db = getDb();
	await db
		.insert(ipPepper)
		.values({ id: 1, value: randomBytes(32).toString("hex") })
		.onConflictDoNothing();
	const [row] = await db.select({ value: ipPepper.value }).from(ipPepper).where(eq(ipPepper.id, 1));
	if (!row?.value) throw new Error("ip_pepper has no row after its insert");
	useStoredPepper(row.value);
	logger.warn(
		"[ip-hash] CONTRIBUTION_IP_PEPPER unset: using a pepper stored in the database, so the per-address caps are on. A copy of the database is then enough to test guessed addresses against their hashes. Set CONTRIBUTION_IP_PEPPER in .env (openssl rand -hex 32; selfhost/README.md, Configuration) to keep the key out of the database."
	);
	return (loaded = "stored");
}

/** Test seam: forget what ensureIpPepper loaded. */
export function resetIpPepperForTest(): void {
	loaded = null;
	useStoredPepper("");
}
