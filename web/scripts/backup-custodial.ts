/**
 * One backup of the custodial store CUSTODIAL_STORAGE_BACKEND configures (hf, s3 or local), into the
 * backup store BACKUP_S3_* names. See storage-backup/README.md for every setting.
 *
 *   pnpm backup:custodial
 *
 * Exits 0 when the snapshot and its manifest are written, 1 otherwise. Logs the store's kind and
 * counts, never an object's path.
 */
import "./setups/harnessEnv"; // FIRST: strip blank scaffold env so `??` reads default correctly
import { exitCleanly } from "./exitCleanly";

// Top-level await: vite-node closes its module server when the entry module finishes evaluating, and the
// dynamic import below needs it open.
try {
	const { runCustodialBackup } = await import("./lib/custodialBackup");
	exitCleanly(await runCustodialBackup(process.env));
} catch (e) {
	console.error("backup-custodial: failed:", (e as Error)?.message ?? e);
	exitCleanly(1);
}
