#!/usr/bin/env bash
# selfhost/README.md, "Rotate the bucket's key", run as written on a stack whose files are in the `s3`
# profile's SeaweedFS and whose account uploaded a document (selfhost.yml's move-files-selfhost job, after
# .github/selfhost-backup-walk.sh seed). Run from selfhost/:
#
#   BACKUP_STATE=dir BACKUP_PROFILES="--profile local --profile s3" selfhost-key-rotation-walk.sh
#
# While web and the worker restart on the new key, a loop downloads the document every quarter second.
# Every answer must be the document (200) or no answer at all (web restarting): a 4xx or 5xx means a read
# was refused, and fails the walk. Then a document uploaded on the new key downloads byte for byte, the old
# document still does, SeaweedFS restarts on the new key, and the old key is refused.
#
# Then the README's own-bucket steps, with SeaweedFS's `weed shell` standing in for the provider's console:
# web moves from one key added at runtime to a second one under the same download loop, and the first is
# deleted while SeaweedFS keeps running. That key must then be refused and every file still download.
#
# ROTATE_INJURE=skip-add leaves out the first step of the SeaweedFS walk, so web restarts on a key
# SeaweedFS never issued: the walk must fail.
set -euo pipefail

state=${BACKUP_STATE:?set BACKUP_STATE to the backup walk directory}
BASE="${BACKUP_BASE:-http://localhost:${PORT:-3000}}"
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${BACKUP_PROFILES:-})
tmp=$(mktemp -d)
prober=""
trap '[ -n "$prober" ] && kill "$prober" 2>/dev/null; rm -rf "$tmp"' EXIT
fail() { echo "ROTATE FAIL: $*" >&2; exit 1; }
# shellcheck source=.github/selfhost-walk-lib.sh
. "$(dirname "$0")/selfhost-walk-lib.sh"

jar="$state/user.jar"
doc=$(cat "$state/doc.path")
download() { # PATH -> sha256 of the bytes, or the HTTP status
	local code
	code=$(curl -s -o "$tmp/got" -w '%{http_code}' --max-time 30 -b "$jar" -H "origin: $BASE" -G \
		--data-urlencode "path=$1" "$BASE/api/storage/file")
	[ "$code" = 200 ] || { echo "HTTP $code: $(head -c 300 "$tmp/got")"; return 1; }
	sha256sum < "$tmp/got" | cut -d' ' -f1
}
envval() { sed -n "s/^$1=//p" .env | tail -n 1; }
# Writes then reads an object with a key pair, from inside the compose network: the S3 port is not published.
key_works() { # KEY SECRET
	local net bucket obj
	net=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$(dc ps -q seaweedfs)")
	bucket=$(envval CUSTODIAL_S3_BUCKET)
	obj="rotate-walk-$RANDOM"
	rc() {
		docker run --rm -i --network "$net" -e RCLONE_CONFIG_D_TYPE=s3 -e RCLONE_CONFIG_D_PROVIDER=Other \
			-e RCLONE_CONFIG_D_ENDPOINT=http://seaweedfs:8333 -e RCLONE_CONFIG_D_FORCE_PATH_STYLE=true \
			-e RCLONE_CONFIG_D_ACCESS_KEY_ID="$1" -e RCLONE_CONFIG_D_SECRET_ACCESS_KEY="$2" \
			rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466 "${@:3}"
	}
	echo rotate | rc "$1" "$2" rcat "d:$bucket/$obj" > /dev/null 2>&1 || return 1
	[ "$(rc "$1" "$2" cat "d:$bucket/$obj" 2> /dev/null)" = rotate ] || return 1
	rc "$1" "$2" deletefile "d:$bucket/$obj" > /dev/null 2>&1 || true
}

add_key() { # KEY SECRET USER: an extra key on the running SeaweedFS
	echo "s3.configure -access_key=$1 -secret_key=$2 -user=$3 -actions=Read,Write,List,Tagging,Admin -apply" |
		dc exec -T seaweedfs weed shell -master=127.0.0.1:9333 > /dev/null
}
# Puts KEY and SECRET in .env and restarts web and the worker on them while the document is downloaded every
# quarter second; fails on any refused download.
switch_web() { # KEY SECRET LABEL
	sed -i -e "s/^AWS_ACCESS_KEY_ID=.*/AWS_ACCESS_KEY_ID=$1/" -e "s/^AWS_SECRET_ACCESS_KEY=.*/AWS_SECRET_ACCESS_KEY=$2/" .env
	: > "$tmp/codes"
	(
		while :; do
			curl -s -o /dev/null -w '%{http_code}\n' --max-time 10 -b "$jar" -H "origin: $BASE" -G \
				--data-urlencode "path=$doc" "$BASE/api/storage/file" >> "$tmp/codes" || true
			sleep 0.25
		done
	) &
	prober=$!
	sleep 2
	local start took ok none bad
	start=$(date +%s)
	dc up -d --no-deps --wait web worker
	healthy
	sleep 3
	kill "$prober" 2>/dev/null || true
	wait "$prober" 2>/dev/null || true
	prober=""
	took=$(($(date +%s) - start))
	ok=$(grep -c '^200$' "$tmp/codes" || true)
	none=$(grep -c '^000$' "$tmp/codes" || true)
	bad=$(grep -vcE '^(200|000)$' "$tmp/codes" || true)
	echo "     $3: $((ok + none + bad)) downloads during the restart: $ok answered, $none unanswered while web restarted, $bad refused; up -d to healthy took ${took} s"
	[ "$bad" = 0 ] || fail "$3: $bad download(s) were refused during the switch: $(grep -vE '^(200|000)$' "$tmp/codes" | sort | uniq -c | tr '\n' ' ')"
	[ "$ok" -gt 0 ] || fail "$3: no download was answered during the switch"
}
# Uploads a new document, and checks it and the walk's first document download byte for byte.
upload_check() { # LABEL
	local name code got
	name="rotate-walk-$(date +%s)-$RANDOM.md"
	printf '# Key rotation walk\n\nWritten on the new key: %s\n' "$(cat /proc/sys/kernel/random/uuid)" > "$tmp/$name"
	code=$(curl -s -o "$tmp/upload" -w '%{http_code}' --max-time 60 -b "$jar" -H "origin: $BASE" \
		-F "file=@$tmp/$name;type=text/markdown" -F folder=documents "$BASE/api/storage")
	case "$code" in 200 | 201) ;; *) fail "$1: the upload on the new key answered HTTP $code: $(head -c 300 "$tmp/upload")" ;; esac
	path=$(curl -sf --max-time 30 -b "$jar" -H "origin: $BASE" "$BASE/api/storage" |
		jq -r --arg n "$name" '.files[] | select(.path | endswith("/" + $n)) | .path' | head -n 1) || fail "GET /api/storage failed"
	[ -n "$path" ] || fail "$1: My files does not list $name after its upload"
	got=$(download "$path") || fail "$1: the new upload does not download: $got"
	[ "$got" = "$(sha256sum < "$tmp/$name" | cut -d' ' -f1)" ] || fail "$1: the new upload downloads different bytes"
	got=$(download "$doc") || fail "$1: the old document does not download on the new key: $got"
	[ "$got" = "$(cat "$state/doc.sha")" ] || fail "$1: the old document downloads different bytes on the new key"
}

healthy
old_key=$(envval AWS_ACCESS_KEY_ID)
old_secret=$(envval AWS_SECRET_ACCESS_KEY)
[ -n "$old_key" ] && [ -n "$old_secret" ] || fail "block S of .env has no AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY"
got=$(download "$doc") || fail "the document does not download before the rotation: $got"
[ "$got" = "$(cat "$state/doc.sha")" ] || fail "the document downloads different bytes before the rotation"
echo "ok   before: the document downloads on the old key"

# Step 1: a second key on the running SeaweedFS.
NEW_KEY=alpha-$(openssl rand -hex 4)
NEW_SECRET=$(openssl rand -hex 32)
if [ "${ROTATE_INJURE:-none}" = skip-add ]; then
	echo "::warning title=injured rotation::the new key is never added to SeaweedFS; this walk must fail"
else
	add_key "$NEW_KEY" "$NEW_SECRET" alpha-rotated
	key_works "$NEW_KEY" "$NEW_SECRET" || fail "the new key cannot write and read the bucket after s3.configure"
	key_works "$old_key" "$old_secret" || fail "the old key stopped working when the new one was added"
	echo "ok   step 1: SeaweedFS takes both keys"
fi

# Steps 2 and 3: the new pair in .env, then web and the worker restart on it.
switch_web "$NEW_KEY" "$NEW_SECRET" seaweedfs
echo "ok   step 3: no download was refused while web and the worker moved to the new key"

# Step 4: an upload on the new key downloads; the old document still does.
upload_check seaweedfs
echo "ok   step 4: an upload made on the new key downloads byte for byte, and so does the old document"

# Step 5: SeaweedFS restarts on the new key, which drops the old one.
dc up -d --wait seaweedfs
healthy
key_works "$NEW_KEY" "$NEW_SECRET" || fail "the new key stopped working when SeaweedFS restarted on it"
if key_works "$old_key" "$old_secret"; then fail "the old key still works after SeaweedFS restarted on the new one"; fi
got=$(download "$path") || fail "the new upload does not download after SeaweedFS restarted: $got"
echo "ok   step 5: SeaweedFS runs on the new key, the old key is refused, and files still download"

# The own-bucket steps. A provider's keys are all issued alongside one another and any can be deleted while
# the store runs, which SeaweedFS's runtime keys reproduce: web first moves to one (FIRST, the key an operator
# starts with), then rotates from it to a second (SECOND) exactly as the README's own-bucket steps say.
FIRST_KEY=alpha-$(openssl rand -hex 4); FIRST_SECRET=$(openssl rand -hex 32)
add_key "$FIRST_KEY" "$FIRST_SECRET" alpha-first
switch_web "$FIRST_KEY" "$FIRST_SECRET" "own bucket, setup"
SECOND_KEY=alpha-$(openssl rand -hex 4); SECOND_SECRET=$(openssl rand -hex 32)
add_key "$SECOND_KEY" "$SECOND_SECRET" alpha-second
key_works "$FIRST_KEY" "$FIRST_SECRET" || fail "own bucket: the first key stopped working when the second was made"
echo "ok   own bucket, step 1: the provider holds both keys"
switch_web "$SECOND_KEY" "$SECOND_SECRET" "own bucket"
echo "ok   own bucket, steps 2 and 3: no download was refused while web and the worker moved to the second key"
upload_check "own bucket"
echo "ok   own bucket, step 4: an upload made on the second key downloads byte for byte, and so does the old document"
echo "s3.configure -user=alpha-first -delete -apply" | dc exec -T seaweedfs weed shell -master=127.0.0.1:9333 > /dev/null
sleep 3
if key_works "$FIRST_KEY" "$FIRST_SECRET"; then fail "own bucket: the first key still works after it was deleted"; fi
got=$(download "$doc") || fail "own bucket: the document does not download after the first key was deleted: $got"
got=$(download "$path") || fail "own bucket: the new upload does not download after the first key was deleted: $got"
echo "ok   own bucket, step 5: the first key is deleted with the store running, it is refused, and files still download"
echo "ROTATE PASS"
