#!/usr/bin/env bash
# Backs up an S3-compatible custodial store the way storage-backup/README.md ("Which store it copies")
# tells an organisation keeping its own files to: `pnpm backup:custodial` from web/, reading the
# store through the app's backend seam. A throwaway SeaweedFS holds two buckets, the store and the
# backup. Two files and one quarantined file go into the store; the backup must log the store's kind
# as `s3`, write a snapshot with its MANIFEST.json, restore one file byte for byte, and leave the
# quarantined file out.
#
#   .github/custodial-backup-s3-smoke.sh      # needs docker, the aws CLI, and web/ installed
#
# Prints one `ok`/`BACKUP FAIL` line per check and `BACKUP PASS` at the end; exits non-zero on any
# failure. Removes its container on exit.
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE=${SEAWEEDFS_IMAGE:-chrislusf/seaweedfs:4.50@sha256:c2658820e763294a9e9de7b36c81e59b879e3459148351aee4e31a126ca64860}
PORT=${BACKUP_SMOKE_PORT:-18333}
NAME=custodial-backup-smoke-$$
ENDPOINT="http://127.0.0.1:$PORT"
STORE=alpha-files
BACKUP=alpha-backups
work=$(mktemp -d)
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT
fail() { echo "BACKUP FAIL: $*" >&2; exit 1; }

# A key made for this run. SeaweedFS takes the AWS_* pair as its one identity, so the store's read key
# and the backup's write key are the same pair here; the deployed job keeps them apart.
AWS_ACCESS_KEY_ID="smoke$(openssl rand -hex 6)"
AWS_SECRET_ACCESS_KEY=$(openssl rand -hex 32)
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
s3() { aws --endpoint-url "$ENDPOINT" s3api "$@"; }

# 1. SeaweedFS with its S3 gateway on loopback, and the two buckets. Small volumes, grown one at a
# time as selfhost/compose.yaml grows them, so a runner with little free disk can still write.
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8333" \
	-e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e WEED_MASTER_VOLUME_GROWTH_COPY_1=1 \
	"$IMAGE" server -s3 -master.volumeSizeLimitMB=64 >/dev/null
for _ in $(seq 1 60); do
	s3 create-bucket --bucket "$STORE" >/dev/null 2>&1 && break
	sleep 2
done
s3 head-bucket --bucket "$STORE" || fail "SeaweedFS never accepted a bucket on $ENDPOINT"
s3 create-bucket --bucket "$BACKUP" >/dev/null
echo "ok   SeaweedFS up with buckets $STORE and $BACKUP"

# 2. The store's files: two of one person's, and one in their quarantine folder.
owner=$(openssl rand -hex 16)
keep="users/$owner/documents/report.bin"
also="users/$owner/conversations/$(openssl rand -hex 12)/notes.txt"
held="users/$owner/quarantine/held.bin"
head -c 4096 /dev/urandom > "$work/report.bin"
echo "a second file" > "$work/notes.txt"
head -c 512 /dev/urandom > "$work/held.bin"
s3 put-object --bucket "$STORE" --key "$keep" --body "$work/report.bin" >/dev/null
s3 put-object --bucket "$STORE" --key "$also" --body "$work/notes.txt" >/dev/null
s3 put-object --bucket "$STORE" --key "$held" --body "$work/held.bin" >/dev/null
echo "ok   3 objects in $STORE, 1 of them quarantined"

# 3. The backup, as README.md says to run it for an s3 store.
(
	cd web
	CUSTODIAL_STORAGE_BACKEND=s3 CUSTODIAL_S3_BUCKET="$STORE" CUSTODIAL_S3_ENDPOINT="$ENDPOINT" \
		CUSTODIAL_S3_REGION="$AWS_REGION" \
		BACKUP_S3_ENDPOINT="$ENDPOINT" BACKUP_S3_BUCKET="$BACKUP" BACKUP_S3_REGION="$AWS_REGION" \
		BACKUP_S3_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" BACKUP_S3_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY" \
		BACKUP_ENV_LABEL=ci SLACK_ALERT_WEBHOOK='' BACKUP_HEARTBEAT_URL='' \
		pnpm --silent backup:custodial
) > "$work/run.log" 2>&1 || { cat "$work/run.log" >&2; fail "pnpm backup:custodial exited non-zero"; }
store_line=$(grep -m1 '"backup":"store"' "$work/run.log" || true)
[ -n "$store_line" ] || { cat "$work/run.log" >&2; fail "the run log has no store line"; }
grep -q '"store":"s3"' <<<"$store_line" || fail "the run log names another store: $store_line"
echo "ok   run log: $store_line"

# 4. The snapshot: its manifest, one file restored byte for byte, nothing from quarantine.
manifest=$(s3 list-objects-v2 --bucket "$BACKUP" --prefix snapshots/ --query 'Contents[].Key' --output text \
	| tr '\t' '\n' | grep -m1 '/MANIFEST.json$' || true)
[ -n "$manifest" ] || fail "no snapshots/<start>/MANIFEST.json in $BACKUP"
prefix=${manifest%MANIFEST.json}
echo "ok   snapshot $prefix has its manifest"
s3 get-object --bucket "$BACKUP" --key "$prefix$keep" "$work/restored.bin" >/dev/null \
	|| fail "the snapshot has no copy of $keep"
cmp -s "$work/report.bin" "$work/restored.bin" || fail "the restored $keep differs from the original"
echo "ok   restored $keep, identical to the original"
s3 get-object --bucket "$BACKUP" --key "$prefix$also" "$work/restored.txt" >/dev/null \
	|| fail "the snapshot has no copy of $also"
echo "ok   the second file is in the snapshot too"
if s3 head-object --bucket "$BACKUP" --key "$prefix$held" >/dev/null 2>&1; then
	fail "the quarantined $held was copied into the snapshot"
fi
echo "ok   the quarantined file was left out"

echo "BACKUP PASS"
