#!/usr/bin/env bash
# Backup and restore as a self-hoster runs them: data put in a running stack, the README's backup
# command, the stack destroyed with its volumes, a fresh one restored by the README's restore commands.
# Run from the stack's directory (selfhost/ or deploy/) by selfhost.yml's backup jobs, which run the
# README commands themselves:
#
#   BACKUP_STATE=dir selfhost-backup-walk.sh seed    # before the backup
#   BACKUP_STATE=dir selfhost-backup-walk.sh check   # after the restore
#
# seed: a guest's and an account's conversation (one answered turn each) and a document the account
#   uploads to My files, each read back over HTTP, plus a digest of the stored IP pepper and the
#   per-address hashes the guest's turns were counted under. All of it goes to BACKUP_STATE.
# check: the restored stack gives back both conversations unchanged and the document byte for byte, each
#   to its owner's old cookie; it holds the same pepper; and a new guest turn from the same address is
#   counted under a hash recorded before the backup, so per-address limits carry over.
#
# BACKUP_PROFILES is the compose arguments ("--profile local" for selfhost/). Prints one ok/BACKUP FAIL
# line per check; exits non-zero on any failure. Needs docker compose, curl, jq and sha256sum, and
# selfhost-walk-lib.sh beside it.
set -euo pipefail

mode=${1:?usage: selfhost-backup-walk.sh seed|check}
state=${BACKUP_STATE:?set BACKUP_STATE to a directory}
BASE="${BACKUP_BASE:-http://localhost:${PORT:-3000}}"
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${BACKUP_PROFILES:-})
mkdir -p "$state"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "BACKUP FAIL: $*" >&2; exit 1; }
# shellcheck source=.github/selfhost-walk-lib.sh
. "$(dirname "$0")/selfhost-walk-lib.sh"

pepper_digest() { sql "select coalesce(md5(string_agg(value, ',')), 'none') from ip_pepper"; }
ip_hashes() { sql "select distinct ip_hash from message_events where ip_hash is not null order by 1"; }
download() { # JAR PATH -> sha256 of the bytes, or the HTTP status
	local code
	code=$(curl -s -o "$tmp/doc" -w '%{http_code}' --max-time 30 -b "$1" -H "origin: $BASE" -G \
		--data-urlencode "path=$2" "$BASE/api/storage/file")
	[ "$code" = 200 ] || { echo "HTTP $code: $(head -c 300 "$tmp/doc")"; return 1; }
	sha256sum < "$tmp/doc" | cut -d' ' -f1
}

if [ "$mode" = seed ]; then
	healthy
	seed_conversations "$state"

	# A document in My files, uploaded by the account the way the page uploads it.
	name="backup-walk-$(date +%s).md"
	printf '# Backup walk\n\nWritten before the backup: %s\n' "$(cat /proc/sys/kernel/random/uuid)" > "$tmp/$name"
	code=$(curl -s -o "$tmp/upload" -w '%{http_code}' --max-time 60 -c "$state/user.jar" -b "$state/user.jar" \
		-H "origin: $BASE" -F "file=@$tmp/$name;type=text/markdown" -F folder=documents "$BASE/api/storage")
	case "$code" in 200 | 201) ;; *) fail "the upload answered HTTP $code: $(head -c 300 "$tmp/upload")" ;; esac
	path=$(curl -sf --max-time 30 -b "$state/user.jar" -H "origin: $BASE" "$BASE/api/storage" |
		jq -r --arg n "$name" '.files[] | select(.path | endswith("/" + $n)) | .path' | head -n 1) || fail "GET /api/storage failed"
	[ -n "$path" ] || fail "My files does not list $name after its upload"
	echo "$path" > "$state/doc.path"
	sha256sum < "$tmp/$name" | cut -d' ' -f1 > "$state/doc.sha"
	got=$(download "$state/user.jar" "$path") || fail "the account cannot download $path: $got"
	[ "$got" = "$(cat "$state/doc.sha")" ] || fail "$path downloads different bytes from the ones uploaded"
	echo "ok   document $path uploaded and downloads byte for byte"

	# With CONTRIBUTION_IP_PEPPER in .env (deploy/README.md's install sets one) the pepper is .env's and
	# the table stays empty; without it web keeps one in ip_pepper, and the backup must carry that row.
	pepper=$(pepper_digest)
	if [ "$pepper" = none ] && ! grep -q '^CONTRIBUTION_IP_PEPPER=..*' .env; then
		fail "no CONTRIBUTION_IP_PEPPER in .env and no ip_pepper row: the per-address caps are off"
	fi
	echo "$pepper" > "$state/pepper.md5"
	ip_hashes > "$state/ip-hashes"
	echo "ok   pepper recorded (ip_pepper md5 ${pepper:0:12}), with $(wc -l < "$state/ip-hashes") per-address hash(es) in message_events"
	echo "BACKUP SEED DONE"
	exit 0
fi

[ "$mode" = check ] || fail "unknown mode $mode"
healthy
check_conversations "$state"
path=$(cat "$state/doc.path")
got=$(download "$state/user.jar" "$path") || fail "the account cannot download $path after the restore: $got"
[ "$got" = "$(cat "$state/doc.sha")" ] || fail "$path downloads different bytes after the restore"
echo "ok   document $path downloads byte for byte with the cookie from before"

pepper=$(pepper_digest)
[ "$pepper" = "$(cat "$state/pepper.md5")" ] ||
	fail "the stored pepper changed (md5 ${pepper:0:12}, was $(cut -c1-12 "$state/pepper.md5")): every per-address hash changes with it"
if [ "$pepper" = none ]; then echo "ok   the pepper is .env's, and ip_pepper is empty as before"; else echo "ok   the stored pepper is the one from before the backup"; fi
if [ -s "$state/ip-hashes" ]; then
	turn "$tmp/guest-after" "Reply with one word: yes or no?" > /dev/null
	ip_hashes > "$tmp/ip-hashes"
	[ "$(wc -l < "$tmp/ip-hashes")" = "$(wc -l < "$state/ip-hashes")" ] ||
		fail "a guest turn from the same address after the restore is counted under a new hash: $(comm -13 "$state/ip-hashes" "$tmp/ip-hashes" | head -c 80)"
	echo "ok   a new guest turn from the same address is counted under the hash from before the backup"
else
	echo "note no turn before the backup recorded a per-address hash; the pepper digest is the check"
fi
# WALK_CONTINUE=1 (selfhost.yml's move-model-selfhost job): each conversation takes a further turn after
# the move, answered, with its earlier messages unchanged.
if [ -n "${WALK_CONTINUE:-}" ]; then
	for who in guest user; do
		cid=$(cat "$state/$who.id")
		continue_turn "$state/$who.jar" "$cid" "Reply with one short sentence: what did I ask you before?"
		after=$(read_back "$state/$who.jar" "$cid") || fail "the $who cannot read $cid after the further turn: $after"
		before=$(jq '.messages | length' "$state/$who.json")
		[ "$(jq '.messages | length' <<< "$after")" -ge $((before + 2)) ] || fail "the further turn in $cid added no question and answer"
		[ "$(jq -c ".messages[:$before]" <<< "$after")" = "$(jq -c '.messages' "$state/$who.json")" ] ||
			fail "the further turn in $cid changed its earlier messages"
		echo "ok   $who conversation $cid continues: a further turn is answered and its earlier messages are unchanged"
	done
fi
echo "BACKUP PASS"
