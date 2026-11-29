# storage-backup

A nightly copy of the custodial storage bucket (the Hugging Face bucket behind My files) to an
S3-compatible store outside Hugging Face. Hugging Face buckets keep no versions, so
without this a leaked `HF_BUCKETS_TOKEN` can erase every stored file for good.

## Which store it copies

The job copies whichever store `CUSTODIAL_STORAGE_BACKEND` configures, the same setting the app reads,
and its first log line names that store's kind, never its location:
`{"backup":"store","env":"production","store":"hf-bucket"}`.

- **Hugging Face** (`hf`, or the setting left unset, as every job configured before the seam is):
  `node backup.mjs`, the Docker image, reads the bucket as described below. Nothing about this path
  changed with the seam.
- **S3-compatible or local disk** (`s3`, `local`): run `pnpm backup:custodial` from `web/`. It reads
  the store through the app's own backend seam (`custodialBackend.ts`) with the app's
  `CUSTODIAL_S3_*` or `CUSTODIAL_LOCAL_DIR` settings, and hands it to this job. For s3, give it a key
  that may only list and get, through the AWS SDK's standard chain (`AWS_ACCESS_KEY_ID` and friends);
  it is separate from what writes the snapshots (see Settings). `node backup.mjs` refuses these settings
  rather than back up Hugging Face in their place.

## What a run does

1. Lists the bucket named by `HF_BUCKETS_REPO` with `BACKUP_HF_TOKEN`, a fine-grained **read-only**
   token minted for this job alone. The app's own `HF_BUCKETS_TOKEN` can delete, so it is never used here.
2. Downloads each file and PutObjects it to `snapshots/<YYYY-MM-DD>T<HHMMSS>Z/<path>` in the backup
   bucket, under the run's own start time, with credentials that may **only write**: they cannot
   list, read or delete what is already there.
   Every PUT carries `If-None-Match: *`, so it can create a key but never replace one, and the AWS
   bucket refuses a PUT without it. Only this run writes under its prefix, so a 412 means a retried PUT
   had already landed, and it counts as written. A second run the same day is a snapshot of its own.
3. Writes `snapshots/<start>/MANIFEST.json` last (every path, size and SHA-256). A snapshot
   without one stopped partway.
4. Pings `BACKUP_HEARTBEAT_URL` on success. A failure posts to `SLACK_ALERT_WEBHOOK`
   (the alerts channel), pings the heartbeat's failure URL (`<url>/fail`) and exits 1. A run that never
   happens, or dies before it can report, shows up as a missed heartbeat. A ping that can't be
   delivered is logged by outcome only, since the URL holds the heartbeat's token, and never fails
   the run.

### Heartbeat

The heartbeat is a Better Stack heartbeat with a period matching the timer (daily) and a grace of a
few hours. Its URL goes in Doppler as `BACKUP_HEARTBEAT_URL`; the AWS deploy refuses to render the
job's env without it.

Files under `users/<id>/quarantine/` are never copied. That folder holds uploads the CSAM scan
matched, and the backup must not keep a second copy of them.

The store's lifecycle rule expires snapshots after the retention window. That is what makes a
person's deletion, or a GDPR erasure, complete: the file leaves the backups when its last snapshot
ages out. The privacy notice has to say where backups live and for how long.

`BACKUP_MIN_FILES` (optional) alerts when the bucket holds fewer files than expected, the shape of
a bulk delete. The snapshots from before it stay restorable until the window expires them.

## Settings

| Variable | What it is |
| --- | --- |
| `HF_BUCKETS_REPO` | the bucket to copy, `buckets/<owner>/<name>`; one job per environment |
| `BACKUP_HF_TOKEN` | read-only HF token for that bucket |
| `BACKUP_S3_ENDPOINT` | the store's S3 endpoint, e.g. `https://s3.eu-central-1.amazonaws.com` |
| `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION` | where snapshots go |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | optional PutObject-only key, for a store outside AWS or the CI smoke. Left unset, the job takes the AWS SDK's default chain, which on the AWS host is its instance role |
| `SLACK_ALERT_WEBHOOK` | the alerts channel |
| `BACKUP_HEARTBEAT_URL` | required dead-man's switch (Better Stack heartbeat, see Heartbeat) |
| `BACKUP_ENV_LABEL` | `preview` or `production`, for the alert text |
| `BACKUP_MIN_FILES` | optional floor for the bulk-delete alert |
| `CUSTODIAL_STORAGE_BACKEND` | optional; `hf` (the default here), `s3` or `local`, as in the app |

## Tests

    npm test

`fixtures/aws-cli-putobject.json` and `fixtures/aws-cli-putobject-session.json` are conditional
PutObjects (`--if-none-match '*'`) the AWS CLI (botocore) signed against a local capture server,
with the example credentials from AWS's SigV4 documentation, the second with a session token as role
credentials carry. `sigv4.mjs` must reproduce each `Authorization` header exactly, which also pins
the key's path encoding.

`.github/custodial-backup-s3-smoke.sh` runs `pnpm backup:custodial` against a SeaweedFS container
with a store and a backup bucket, then restores one file byte for byte and checks the quarantined
file stayed out. CI runs it as the `s3-store` job; locally it needs docker, the aws CLI and web/
installed.

## Where it runs

Anywhere a daily timer can start a container or a Node process: the `Dockerfile` here for the Hugging Face store,
`pnpm backup:custodial` from `web/` for an S3 or local store. Give it credentials that may only write snapshots, and
keep the backup store apart from the store it copies, so one leaked credential cannot erase both.
A deployment is proven by a restore of one file, and a delete and a read with the backup's credentials,
both refused.
