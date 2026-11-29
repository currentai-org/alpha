// Nightly copy of the custodial storage bucket to a store outside Hugging Face.
//
// Hugging Face buckets keep no versions, and the app's HF_BUCKETS_TOKEN can delete as well as read,
// so today a leaked token or a bad deploy can erase every stored file for good. This job holds
// neither of the credentials that could do that:
//
//   - it reads the bucket with its own read-only HF token (BACKUP_HF_TOKEN), never HF_BUCKETS_TOKEN;
//   - it writes with credentials that may only PutObject, so it can't read or delete the backups
//     either. On the AWS host those are the instance role's short-lived credentials; elsewhere a
//     static BACKUP_S3_* key pair.
//
// Every PutObject carries If-None-Match: *, and the AWS bucket refuses one without it, so a leaked
// credential can add files but cannot replace a snapshot already written. Each run writes under a
// prefix of its own start time, so a 412 can only come from this run retrying a PUT whose first try
// landed without an answer: the bytes there are this run's, and it counts as written.
//
// Each run writes a full snapshot under snapshots/<YYYY-MM-DD>T<HHMMSS>Z/ (its start time), then
// MANIFEST.json last, so a second run on the same day is a snapshot of its own. A snapshot
// without a manifest stopped partway through. A write-only key can't list what is already there, so
// an incremental copy would need a record the job could trust; a full copy needs none. The store's
// lifecycle rule expires snapshots after the retention window, so a file someone deletes leaves the
// backups when its last snapshot ages out.
//
// Files under users/<id>/quarantine/ are never copied. That folder holds uploads the CSAM scan
// matched (csamScan.ts), and a backup must not become a second place that keeps them.
//
// A failure posts to SLACK_ALERT_WEBHOOK (the alerts channel), pings BACKUP_HEARTBEAT_URL's failure URL
// and exits non-zero. A success pings BACKUP_HEARTBEAT_URL, so a job that stops running at all is
// caught by the missed heartbeat.

import { amzDateOf, authorization, encodeKey, sha256Hex } from "./sigv4.mjs";

const QUARANTINE = /^users\/[^/]+\/quarantine\//;

export function isQuarantined(path) {
	return QUARANTINE.test(path);
}

/** Retries `fn` on a thrown error, waiting 1 s then 4 s. The last error propagates. */
export async function withRetry(fn, { attempts = 3, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
	for (let i = 1; ; i++) {
		try {
			return await fn();
		} catch (err) {
			if (i >= attempts) throw err;
			await wait(4 ** (i - 1) * 1000);
		}
	}
}

/**
 * Copies every file `listEntries` yields to `snapshots/<start>/<path>` through `put`, then writes the
 * manifest. `download` returns the bytes, or null when the file was deleted after it was listed.
 * Throws on the first file that fails after its retries, leaving that snapshot without a manifest.
 *
 * Every `progressEvery` files it logs a progress line, with `stats()` merged in (the Hub 429 count
 * for a Hugging Face source), so a run that is slow or being throttled shows it while it runs. The
 * job reads on the same Hugging Face account as the app, so its pace is part of the app's quota.
 */
export async function runBackup({
	listEntries,
	download,
	put,
	now = () => new Date(),
	retry = withRetry,
	progressEvery = 1000,
	log = (line) => console.log(JSON.stringify(line)),
	stats = () => ({}),
}) {
	const started = now();
	const date = started.toISOString().slice(0, 10);
	// The run's start to the second: a rerun the same day never meets this run's keys, so a 412 below
	// is never someone else's bytes under this run's manifest.
	const snapshot = `${date}T${started.toISOString().slice(11, 19).replace(/:/g, "")}Z`;
	const prefix = `snapshots/${snapshot}/`;
	const manifest = [];
	let bytes = 0;
	let quarantined = 0;
	let vanished = 0;

	for await (const entry of listEntries()) {
		if (entry.type !== "file") continue;
		if (isQuarantined(entry.path)) {
			quarantined++;
			continue;
		}
		const body = await retry(() => download(entry.path));
		if (body === null) {
			vanished++;
			continue;
		}
		const sha256 = sha256Hex(body);
		await retry(() => put(prefix + entry.path, body, sha256));
		manifest.push({ path: entry.path, size: body.length, sha256 });
		bytes += body.length;
		if (manifest.length % progressEvery === 0) {
			log({ backup: "progress", files: manifest.length, bytes, ms: now().getTime() - started.getTime(), ...stats() });
		}
	}

	const summary = {
		date,
		snapshot,
		files: manifest.length,
		bytes,
		quarantined,
		vanished,
		startedAt: started.toISOString(),
	};
	const manifestBody = Buffer.from(JSON.stringify({ ...summary, entries: manifest }, null, 1));
	await retry(() => put(`${prefix}MANIFEST.json`, manifestBody, sha256Hex(manifestBody)));
	return { ...summary, ...stats(), ms: now().getTime() - started.getTime() };
}

/**
 * A fetch for the Hub SDK that counts 429s and keeps the last one's ratelimit headers, which name
 * the quota that ran out ("api" or "resolvers") and what is left. Never a URL, path or body.
 */
export function throttleCountingFetch(fetchImpl = fetch) {
	const state = { hubThrottled: 0 };
	const counted = async (input, init) => {
		const res = await fetchImpl(input, init);
		if (res.status === 429) {
			state.hubThrottled++;
			const ratelimit = res.headers.get("ratelimit");
			const policy = res.headers.get("ratelimit-policy");
			if (ratelimit) state.hubRatelimit = ratelimit.slice(0, 200);
			if (policy) state.hubRatelimitPolicy = policy.slice(0, 200);
		}
		return res;
	};
	return { fetch: counted, stats: () => ({ ...state }) };
}

/**
 * A `put` that PutObjects into an S3-compatible bucket, path-style, only if the key is not already
 * there. `credentials` is a static `{ accessKeyId, secretAccessKey, sessionToken? }` or a function
 * returning one; a function is asked on every PUT, so a run longer than one set of role credentials
 * signs with the next (the SDK's default chain refreshes five minutes before expiry). `checksum: "sha256"` adds
 * x-amz-checksum-sha256, which S3 checks against the body and a bucket with Object Lock requires on every PUT.
 */
export function s3Put({ endpoint, bucket, region, credentials, checksum, fetchImpl = fetch, now = () => new Date() }) {
	if (checksum !== undefined && checksum !== "sha256") throw new Error(`BACKUP_S3_CHECKSUM is sha256 or unset, not ${JSON.stringify(checksum)}`);
	const base = new URL(endpoint);
	return async (key, body, sha256) => {
		const { accessKeyId, secretAccessKey, sessionToken } =
			typeof credentials === "function" ? await credentials() : await credentials;
		const path = `${base.pathname.replace(/\/$/, "")}/${encodeKey(bucket)}/${encodeKey(key)}`;
		const amzDate = amzDateOf(now());
		const signed = {
			host: base.host,
			"content-type": "application/octet-stream",
			"if-none-match": "*",
			...(checksum ? { "x-amz-checksum-sha256": Buffer.from(sha256, "hex").toString("base64") } : {}),
			"x-amz-content-sha256": sha256,
			"x-amz-date": amzDate,
			...(sessionToken ? { "x-amz-security-token": sessionToken } : {}),
		};
		const auth = authorization({
			method: "PUT",
			path,
			headers: signed,
			payloadHash: sha256,
			amzDate,
			region,
			accessKeyId,
			secretAccessKey,
		});
		const { host: _host, ...headers } = signed;
		const res = await fetchImpl(new URL(path, base), {
			method: "PUT",
			headers: { ...headers, authorization: auth },
			body,
		});
		// Already written: only this run uses its prefix, so this is a retry whose first PUT landed.
		if (res.status === 412) return;
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(`PUT ${key} answered ${res.status}: ${text.slice(0, 300)}`);
		}
	};
}

/**
 * The store's credentials: the BACKUP_S3_* key pair when one is set (a self-hosted store, the CI
 * smoke), otherwise the AWS default chain, which on the backup host is the instance role.
 */
export function s3Credentials(env, chain = defaultChain) {
	const accessKeyId = env.BACKUP_S3_ACCESS_KEY_ID?.trim();
	if (accessKeyId) return { accessKeyId, secretAccessKey: required(env, "BACKUP_S3_SECRET_ACCESS_KEY") };
	return chain();
}

/**
 * The AWS SDK's default credential chain, loaded only when there is no static key, so the static-key
 * path (and web/'s import of this file) needs nothing installed here. Returns a function that asks
 * the chain on every call; the chain memoizes and refreshes before expiry.
 */
function defaultChain() {
	let provider;
	return async () => {
		if (!provider) {
			const { defaultProvider } = await import("@aws-sdk/credential-provider-node").catch((err) => {
				throw new Error(`no BACKUP_S3_ACCESS_KEY_ID, and the AWS default credential chain is not installed (npm ci in storage-backup/): ${err.message}`);
			});
			provider = defaultProvider();
		}
		return provider();
	};
}

function required(env, name) {
	const value = env[name]?.trim();
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

async function postAlert(webhook, text, fetchImpl) {
	if (!webhook) {
		console.error(JSON.stringify({ alert: "SLACK_ALERT_WEBHOOK unset, alert not delivered", text }));
		return;
	}
	const res = await fetchImpl(webhook, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	if (!res.ok) console.error(JSON.stringify({ alert: `webhook answered ${res.status}`, text }));
}

/**
 * Reports a run's outcome to a Better Stack heartbeat: the URL itself for a good run, `<url>/fail`
 * for a failed one. It never throws. A ping that does not arrive is logged by its outcome only (the
 * URL holds the heartbeat's secret token), and a lost success ping then shows up as a missed
 * heartbeat, so it must not turn a good run into a failed one.
 */
export async function pingHeartbeat(url, ok, fetchImpl = fetch) {
	if (!url) return;
	const target = ok ? url : `${url.replace(/\/+$/, "")}/fail`;
	try {
		const res = await fetchImpl(target, { method: "GET", signal: AbortSignal.timeout(10_000) });
		if (!res.ok) console.error(JSON.stringify({ heartbeat: ok ? "ok" : "fail", status: res.status }));
	} catch (err) {
		const error = err instanceof Error ? err.name : "error";
		console.error(JSON.stringify({ heartbeat: ok ? "ok" : "fail", error }));
	}
}

/** The Hugging Face bucket in HF_BUCKETS_REPO, read with the job's own read-only BACKUP_HF_TOKEN. */
function hfSource(env, hub) {
	const repo = required(env, "HF_BUCKETS_REPO");
	const accessToken = required(env, "BACKUP_HF_TOKEN");
	const { fetch: hubFetch, stats } = throttleCountingFetch();
	return {
		kind: "hf-bucket",
		name: repo,
		stats,
		listEntries: async function* () {
			const { listFiles } = hub ?? (await import("@huggingface/hub"));
			yield* listFiles({ repo, recursive: true, accessToken, fetch: hubFetch });
		},
		download: async (path) => {
			const { downloadFile } = hub ?? (await import("@huggingface/hub"));
			const blob = await downloadFile({ repo, path, accessToken, fetch: hubFetch });
			return blob === null ? null : Buffer.from(await blob.arrayBuffer());
		},
	};
}

/**
 * The job as the machine runs it. Returns the process exit code.
 *
 * `source` resolves the store to copy, as `{ kind, listEntries, download }`, or to null for the
 * default. Left out, or resolving to null, the job reads the Hugging Face bucket in HF_BUCKETS_REPO, as
 * it always has. web/scripts/backup-custodial.ts passes the store CUSTODIAL_STORAGE_BACKEND configures
 * (s3 or local), read through the app's own backend seam, so this file never chooses one.
 */
export async function main(env = process.env, { fetchImpl = fetch, hub, source } = {}) {
	const label = env.BACKUP_ENV_LABEL || "unlabelled";
	try {
		const configured = env.CUSTODIAL_STORAGE_BACKEND?.trim();
		if (!source && configured && configured !== "hf" && configured !== "hf-bucket") {
			// Backing up the Hugging Face bucket here would report success while the files people keep
			// in the configured store went uncopied.
			throw new Error(
				`CUSTODIAL_STORAGE_BACKEND is ${JSON.stringify(configured)}; this entrypoint reads Hugging Face only, run \`pnpm backup:custodial\` from web/`
			);
		}
		const from = (source && (await source())) ?? hfSource(env, hub);
		const put = s3Put({
			endpoint: required(env, "BACKUP_S3_ENDPOINT"),
			bucket: required(env, "BACKUP_S3_BUCKET"),
			region: required(env, "BACKUP_S3_REGION"),
			checksum: env.BACKUP_S3_CHECKSUM?.trim() || undefined,
			credentials: s3Credentials(env),
			fetchImpl,
		});
		// The kind only: never a credential, a path or an object name.
		console.log(JSON.stringify({ backup: "store", env: label, store: from.kind }));
		const result = await runBackup({ listEntries: from.listEntries, download: from.download, put, stats: from.stats });
		const named = from.kind === "hf-bucket" ? { repo: from.name } : { store: from.kind };
		console.log(JSON.stringify({ backup: "ok", env: label, ...named, ...result }));

		// A store that shrank sharply may have been wiped. The snapshots from before it are still in
		// the backup, until the retention window expires them, so a person has that long to restore.
		const minFiles = Number(env.BACKUP_MIN_FILES || 0);
		if (result.files < minFiles) {
			const where = from.kind === "hf-bucket" ? from.name : `the ${from.kind} store`;
			await postAlert(
				env.SLACK_ALERT_WEBHOOK,
				`:warning: Storage backup (${label}): ${where} held ${result.files} files, below the expected minimum of ${minFiles}. If files were deleted in bulk, restore from a snapshot dated before ${result.date} before the retention window expires it.`,
				fetchImpl
			);
		}
		await pingHeartbeat(env.BACKUP_HEARTBEAT_URL, true, fetchImpl);
		return 0;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(JSON.stringify({ backup: "failed", env: label, error: message }));
		await postAlert(
			env.SLACK_ALERT_WEBHOOK,
			`:rotating_light: Storage backup (${label}) failed: ${message}. Tonight's snapshot has no manifest and is incomplete.`,
			fetchImpl
		).catch(() => {});
		await pingHeartbeat(env.BACKUP_HEARTBEAT_URL, false, fetchImpl);
		return 1;
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	process.exitCode = await main();
}
