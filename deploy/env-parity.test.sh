#!/usr/bin/env bash
# shellcheck disable=SC2016 # the backticks are Markdown the pattern matches, not an expansion
# Every setting ../selfhost/README.md names for .env reaches the app on the published-image stack too.
# The check writes a .env setting each ALL_CAPS name that README backticks or assigns at a line's start,
# asks Compose for the resolved deploy/compose.yaml, and fails naming every key the web or worker
# service does not receive.
# It also fails when PORT, the host port in .env, would reach either server as its own listen port in
# deploy/ or selfhost/. Run by ci.yml's workflow-lint job; it needs only `docker compose` and jq, and
# starts nothing.
set -uo pipefail
export LC_ALL=C
root=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

{
	grep -oE '`[A-Z][A-Z0-9_]{2,}`' "$root/selfhost/README.md" | tr -d '`'
	grep -oE '^[[:space:]]*[A-Z][A-Z0-9_]{2,}=' "$root/selfhost/README.md" | tr -d ' \t='
} | sort -u |
	# Read on the host, never by the app: COMPOSE_FILE by Compose to find its files, ALPHA_UPDATE_* by update.sh,
	# ALERT_URL by update.sh and the monitor profile, RESTIC_*, ALPHA_BACKUP_* and MASTER_KEY_OFFBOX by backup.sh.
	grep -vE '^(COMPOSE_FILE|ALPHA_UPDATE_[A-Z0-9_]+|ALERT_URL|RESTIC_[A-Z0-9_]+|ALPHA_BACKUP_[A-Z0-9_]+|MASTER_KEY_OFFBOX)$' > "$dir/keys"
[ -s "$dir/keys" ] || { echo "FAIL no settings found in selfhost/README.md" >&2; exit 1; }
# "1" is a value every key accepts where Compose reads it itself (a port, a replica count, a profile).
sed 's/$/=1/' "$dir/keys" > "$dir/env"

resolved() { # compose-dir out
	(cd "$1" && docker compose config --format json 2> "$dir/err") > "$2" && return 0
	echo "FAIL docker compose config in $1:" >&2; cat "$dir/err" >&2; return 1
}

failed=0
# env_file names .env, so a stand-in .env sits beside each compose file for the run only.
for stack in deploy selfhost; do
	if [ -e "$root/$stack/.env" ]; then
		echo "FAIL $stack/.env exists; run this from a clean checkout" >&2; exit 1
	fi
done
cp "$dir/env" "$root/deploy/.env"; cp "$dir/env" "$root/selfhost/.env"
trap 'rm -rf "$dir" "$root/deploy/.env" "$root/selfhost/.env"' EXIT

resolved "$root/deploy" "$dir/deploy.json" || exit 1
for svc in web worker; do
	jq -r --arg s "$svc" '.services[$s].environment // {} | keys[]' "$dir/deploy.json" | sort -u > "$dir/$svc"
	missing=$(comm -23 "$dir/keys" "$dir/$svc" | tr '\n' ' ')
	if [ -n "$missing" ]; then
		echo "FAIL deploy $svc does not receive: $missing" >&2; failed=1
	else
		echo "ok   deploy $svc receives all $(wc -l < "$dir/keys") settings selfhost/README.md names"
	fi
done

resolved "$root/selfhost" "$dir/selfhost.json" || exit 1
for stack in deploy selfhost; do
	for svc in web worker; do
		port=$(jq -r --arg s "$svc" '.services[$s].environment.PORT // "unset"' "$dir/$stack.json")
		if [ "$port" = 3000 ] || [ "$port" = unset ]; then
			echo "ok   $stack $svc listens on 3000 whatever PORT .env sets"
		else
			echo "FAIL $stack $svc gets PORT=$port from .env, not the container's 3000" >&2; failed=1
		fi
	done
done
exit "$failed"
