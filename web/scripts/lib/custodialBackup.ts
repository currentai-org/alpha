// The nightly backup of the custodial store, for whichever store this deployment keeps its files in
//. storage-backup/backup.mjs does the copying, the manifest, the alerts and the heartbeat;
// this file only hands it the store, read through the app's own backend seam (custodialBackend.ts),
// so the job and the app can never disagree about which store a deployment uses.
//
// Hugging Face stays on backup.mjs's own path, which reads with the job's read-only BACKUP_HF_TOKEN.
// The seam's Hugging Face backend would read with HF_BUCKETS_TOKEN, which can delete, and the job must
// never hold that. For the same reason an unset CUSTODIAL_STORAGE_BACKEND means Hugging Face here:
// the job's settings predate the seam, and today's production backup must run unchanged.
//
// For s3 the seam reads with the AWS SDK's default credential chain; give the job a key that may only
// list and get. It is separate from BACKUP_S3_*, the write-only key for the backup store.
import { main } from "../../../storage-backup/backup.mjs";

type Env = Record<string, string | undefined>;
type Hub = { listFiles: unknown; downloadFile: unknown };

/** Runs one backup of the configured store. Returns the process exit code. */
export async function runCustodialBackup(
	env: Env,
	deps: { fetchImpl?: typeof fetch; hub?: Hub } = {}
): Promise<number> {
	const { config } = await import("../../src/lib/chat/server/config");
	const { configuredKind, custodialBackend } = await import("../../src/lib/chat/server/storage/custodialBackend");
	const source = async () => {
		if (!config.CUSTODIAL_STORAGE_BACKEND?.trim()) return null;
		const kind = configuredKind();
		if (typeof kind !== "string") throw new Error(kind.error);
		if (kind === "hf-bucket") return null;
		const backend = await custodialBackend();
		return {
			kind: backend.kind,
			listEntries: () => backend.list(""),
			download: async (objectPath: string) => {
				const blob = await backend.get(objectPath);
				return blob === null ? null : Buffer.from(await blob.arrayBuffer());
			},
		};
	};
	const hub = deps.hub ?? (await import("@huggingface/hub"));
	return main(env, { fetchImpl: deps.fetchImpl ?? fetch, hub, source });
}
