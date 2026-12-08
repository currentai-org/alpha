#!/usr/bin/env bash
# Move a running stack's files (My files and chat uploads) from the `files` volume to an S3-compatible
# bucket, keeping every byte. README.md, "Move your install", gives the steps around it.
#
#   1. Fill in block S of .env (CUSTODIAL_S3_BUCKET, CUSTODIAL_S3_ENDPOINT unless AWS, CUSTODIAL_S3_REGION,
#      AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) and leave CUSTODIAL_STORAGE_BACKEND unset. The bucket must
#      exist; the bundled SeaweedFS (--profile s3) makes its own.
#   2. ./move-files.sh
#
# In order: backup.sh first; stop web and the worker, so no file changes during the copy; rclone copies
# the volume into the bucket under the same object paths the app uses; `rclone check --one-way` then
# reads every file back from the bucket and compares size and checksum. Only when every file matches does
# it write CUSTODIAL_STORAGE_BACKEND=s3 into .env (keeping the old one as .env.before-move-<time>) and
# start web and the worker on the bucket. A failure at any step leaves the stack on the volume.
#
# The `files` volume is left in place. Undo: put .env.before-move-<time> back as .env and run your usual
# `docker compose ... up -d`. Files written to the bucket after the move are not on the volume.
#
# rclone (MIT) runs as a container on the stack's network, so the endpoint resolves as it does for web.
# Needs docker compose on the host.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "${ALPHA_COMPOSE_DIR:-$here}"
[ -f .env ] || { echo "move-files: no .env in $(pwd)" >&2; exit 1; }
RCLONE_IMAGE=${RCLONE_IMAGE:-rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466}

# The last value .env gives a key, without surrounding quotes.
envval() {
	local v
	v=$(sed -n "s/^[[:space:]]*$1=//p" .env | tail -n 1)
	v=${v#[\"\']}; printf '%s' "${v%[\"\']}"
}
[ "$(envval CUSTODIAL_STORAGE_BACKEND)" != s3 ] || { echo "move-files: .env already keeps files in a bucket; nothing to move" >&2; exit 1; }
bucket=$(envval CUSTODIAL_S3_BUCKET)
[ -n "$bucket" ] || { echo "move-files: set CUSTODIAL_S3_BUCKET (block S of .env.example) first" >&2; exit 1; }
# rclone reads its remote from the environment; the key pair goes in by name, never on a command line.
export RCLONE_CONFIG_DST_TYPE=s3
export RCLONE_CONFIG_DST_PROVIDER=Other
export RCLONE_CONFIG_DST_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID:-$(envval AWS_ACCESS_KEY_ID)}
RCLONE_CONFIG_DST_ACCESS_KEY_ID=${RCLONE_CONFIG_DST_ACCESS_KEY_ID:-$(envval FILES_ACCESS_KEY)}
export RCLONE_CONFIG_DST_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY:-$(envval AWS_SECRET_ACCESS_KEY)}
RCLONE_CONFIG_DST_SECRET_ACCESS_KEY=${RCLONE_CONFIG_DST_SECRET_ACCESS_KEY:-$(envval FILES_SECRET_KEY)}
RCLONE_CONFIG_DST_ENDPOINT=$(envval CUSTODIAL_S3_ENDPOINT)
export RCLONE_CONFIG_DST_ENDPOINT
RCLONE_CONFIG_DST_REGION=$(envval CUSTODIAL_S3_REGION)
export RCLONE_CONFIG_DST_REGION
[ -n "$RCLONE_CONFIG_DST_REGION" ] || RCLONE_CONFIG_DST_REGION=us-east-1
# An endpoint you name is path-style unless .env says otherwise, as the app treats it; AWS is not.
pathstyle=$(envval CUSTODIAL_S3_FORCE_PATH_STYLE)
if [ -n "$RCLONE_CONFIG_DST_ENDPOINT" ]; then
	export RCLONE_CONFIG_DST_FORCE_PATH_STYLE=${pathstyle:-true}
else
	RCLONE_CONFIG_DST_PROVIDER=AWS
	export RCLONE_CONFIG_DST_FORCE_PATH_STYLE=${pathstyle:-false}
fi
[ -n "$RCLONE_CONFIG_DST_ACCESS_KEY_ID" ] && [ -n "$RCLONE_CONFIG_DST_SECRET_ACCESS_KEY" ] \
	|| { echo "move-files: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (block S) first" >&2; exit 1; }

web=$(docker compose ps -q web)
[ -n "$web" ] || { echo "move-files: web is not running here; start the stack first" >&2; exit 1; }
project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$web")
network=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$web" | awk '{print $1}')
# The volume web keeps the local store in: `files` in selfhost/compose.yaml, `local-files` in deploy/'s.
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data/files"}}{{.Name}}{{end}}{{end}}' "$web")
[ -n "$volume" ] || volume="${project}_files"
docker volume inspect "$volume" >/dev/null 2>&1 || { echo "move-files: this stack has no $volume volume" >&2; exit 1; }
started=$(date +%s)

rclone() {
	docker run --rm --network "$network" -v "$volume:/volume:ro" \
		-e RCLONE_CONFIG_DST_TYPE -e RCLONE_CONFIG_DST_PROVIDER -e RCLONE_CONFIG_DST_ACCESS_KEY_ID \
		-e RCLONE_CONFIG_DST_SECRET_ACCESS_KEY -e RCLONE_CONFIG_DST_ENDPOINT -e RCLONE_CONFIG_DST_REGION \
		-e RCLONE_CONFIG_DST_FORCE_PATH_STYLE "$RCLONE_IMAGE" "$@"
}

# 1. A backup first, whatever happens next.
"$here/backup.sh"

# The bucket answers before anything stops.
rclone lsf --max-depth 1 "dst:$bucket" >/dev/null \
	|| { echo "move-files: the bucket $bucket does not answer with block S's endpoint and keys" >&2; exit 1; }

# 2. Nothing writes during the copy.
writers=()
for svc in web worker; do
	while read -r id; do [ -n "$id" ] && writers+=("$id"); done < <(docker ps -q \
		--filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$svc")
done
trap '[ "${#writers[@]}" = 0 ] || docker start "${writers[@]}" >/dev/null; echo "MOVE FAILED: the stack keeps its files in the volume as before" >&2' EXIT
[ "${#writers[@]}" = 0 ] || docker stop -t 30 "${writers[@]}" >/dev/null

# 3. Copy under the same object paths (the local store keeps <dir>/<path>, the bucket <path>), then read
# every file back from the bucket and compare it.
files=$(docker run --rm -v "$volume:/volume:ro" --entrypoint sh "$RCLONE_IMAGE" -c 'find /volume -type f | wc -l')
rclone copy --checksum /volume "dst:$bucket"
echo "ok   $files files copied to $bucket"
rclone check --one-way --checksum /volume "dst:$bucket"
echo "ok   every file reads back from $bucket with the same size and checksum"

# 4. Point the stack at the bucket.
kept=".env.before-move-$(date -u +%Y%m%dT%H%M%SZ)"
cp -p .env "$kept"
grep -vE '^[[:space:]]*CUSTODIAL_STORAGE_BACKEND=' "$kept" > .env.move-files.tmp || true
printf 'CUSTODIAL_STORAGE_BACKEND=s3\n' >> .env.move-files.tmp
chmod --reference="$kept" .env.move-files.tmp 2>/dev/null || true
mv .env.move-files.tmp .env
echo "ok   .env keeps files in $bucket (the old one is $kept)"
trap - EXIT
services=()
for svc in web worker; do
	[ -n "$(docker compose ps -a -q "$svc" 2>/dev/null)" ] && services+=("$svc")
done
docker compose up -d --no-deps --force-recreate --wait "${services[@]}"
echo "MOVE DONE in $(($(date +%s) - started)) s: files are read from $bucket; the volume $volume is kept"
