/**
 * Rewraps each owner's custodial key object from one KMS key to another.
 *
 *   pnpm rewrap:custodial-kms --from <kid>[,<kid>] --to <kid>            dry run: count, write nothing
 *   pnpm rewrap:custodial-kms --from <kid>[,<kid>] --to <kid> --apply    rewrap
 *
 * The kids and their key ARNs come from CUSTODIAL_MASTER_KMS_KEYS, and the store from the same env the
 * app uses (CUSTODIAL_STORAGE_BACKEND, CUSTODIAL_S3_* or CUSTODIAL_LOCAL_DIR). Credentials come from the
 * AWS SDK's default chain (set AWS_PROFILE); the caller needs kms:ReEncryptFrom on each source key and
 * kms:ReEncryptTo on the target. Only `_keys/` objects are read; the owner's age identity stays inside
 * KMS (ReEncrypt), and sealed files are never opened. The old wrapped copy of each object is kept under
 * `_rewrap/<kid>/`. Safe to rerun. Prints counts only, never a path or key material.
 *
 * Exits 0 when no key object failed or conflicted, 1 otherwise, 2 when refused.
 */
import "./setups/harnessEnv"; // FIRST: strip blank scaffold env so `??` reads defaults correctly
import { exitCleanly } from "./exitCleanly";

function flag(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

async function main(args: string[]): Promise<number> {
	const from = (flag(args, "--from") ?? "").split(",").filter(Boolean);
	const to = flag(args, "--to");
	const apply = args.includes("--apply");
	if (!from.length || !to || args.some((a) => a.startsWith("--") && !["--from", "--to", "--apply"].includes(a))) {
		console.error("usage: pnpm rewrap:custodial-kms --from <kid>[,<kid>] --to <kid> [--apply]");
		return 2;
	}
	const { config } = await import("../src/lib/chat/server/config");
	let kmsKeys: Map<string, string>;
	try {
		const parsed = JSON.parse(config.CUSTODIAL_MASTER_KMS_KEYS ?? "") as Record<string, unknown>;
		kmsKeys = new Map(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
	} catch {
		console.error("rewrap-custodial-kms: refused: CUSTODIAL_MASTER_KMS_KEYS must be a JSON map of kid to key ARN");
		return 2;
	}
	const { custodialBackend } = await import("../src/lib/chat/server/storage/custodialBackend");
	let backend;
	try {
		backend = await custodialBackend();
	} catch (e) {
		console.error(`rewrap-custodial-kms: refused: ${(e as Error).message}`);
		return 2;
	}
	const { rewrapOwnerKeys, formatRewrapTotals } = await import("../src/lib/chat/server/storage/custodialRewrap");
	let totals;
	try {
		totals = await rewrapOwnerKeys(backend, { kmsKeys, from, to, dryRun: !apply });
	} catch (e) {
		console.error(`rewrap-custodial-kms: refused: ${(e as Error).message}`);
		return 2;
	}
	console.log(formatRewrapTotals(totals, { dryRun: !apply, from, to }));
	return totals.failed || totals.conflicts ? 1 : 0;
}

try {
	exitCleanly(await main(process.argv.slice(2)));
} catch (e) {
	console.error("rewrap-custodial-kms: failed:", (e as Error)?.message ?? e);
	exitCleanly(1);
}
