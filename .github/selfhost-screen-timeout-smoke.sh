#!/usr/bin/env bash
# What a self-host does when its safety screen runs out of time (SAFETY_SCREEN_ON_TIMEOUT), on a stack already
# up with --profile local --profile safety. For each setting, `answer` (the default) and `decline`, it
# recreates web and sends ordinary guest messages, longer or shorter each time, until the web log writes its
# SCREEN TIMED OUT line for one; then that turn must have been answered, or refused as unchecked.
# The messages are invented text about a garden, so nothing here needs withholding from the log.
#
# Prints `SAFETY timeout <setting>: ...` per turn. Exit codes: 0 both settings did what they say; 1 no turn
# timed out within the tries (CPU speed decides that, so the workflow only reports it); 2 a timed-out turn was
# handled against its setting.
set -uo pipefail
cd "$(dirname "$0")/../selfhost" || exit 1
BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
TRIES="${TIMEOUT_TRIES:-6}"
compose() { docker compose --profile local --profile safety "$@"; }
count() { compose logs --no-color --no-log-prefix web 2>/dev/null | grep -c "$1" || true; }

# message <chars> <seed>: sentences that differ per seed, so the classifier's prompt cache never holds them.
message() {
	awk -v n="$1" -v s="$2" 'BEGIN { m = "Reply with one short sentence. Here are my garden notes, book " s ".";
		for (i = 1; length(m) < n; i++) m = m " In week " i " of plot " s "-" i * 7 % 31 " we watered " i * 13 % 47 " rows of beans and picked " i * 5 % 23 " tomatoes.";
		print substr(m, 1, n) }'
}

worst=0
seed=0
for setting in answer decline; do
	SAFETY_SCREEN_ON_TIMEOUT=$setting compose up -d --no-deps --no-build --wait --wait-timeout 300 web >/dev/null 2>&1 || {
		echo "SAFETY timeout $setting: web did not come back up"
		exit 2
	}
	model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
	low=0 high=11000 chars=2000 seen=false
	for _ in $(seq "$TRIES"); do
		seed=$((seed + 1))
		jar=$(mktemp) stream=$(mktemp)
		cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
			-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
		[ -n "$cid" ] || { echo "SAFETY timeout $setting: no conversation"; exit 2; }
		data=$(jq -cn --arg p "$(message "$chars" "$seed")" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{inputs:$p, id:$id, is_retry:false}')
		before=$(count 'SCREEN TIMED OUT') started=$(date +%s)
		curl -sN --max-time 300 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" >"$stream"
		secs=$(($(date +%s) - started)) after=$(count 'SCREEN TIMED OUT')
		unscreened=$(jq -Rs '[split("\n")[] | fromjson? | select(.type == "safety" and .unscreened == true)] | length > 0' <"$stream")
		safety=$(jq -Rs '[split("\n")[] | fromjson? | select(.type == "safety")] | length > 0' <"$stream")
		rm -f "$jar" "$stream"
		if [ "$after" -gt "$before" ]; then
			seen=true
			if [ "$safety" = false ]; then did=answer; elif [ "$unscreened" = true ]; then did=decline; else did=other; fi
			if [ "$did" = "$setting" ]; then verdict=PASS; else verdict=FAIL worst=2; fi
			echo "SAFETY timeout $setting: $verdict, a $chars-character message timed out and the turn was: $did (${secs}s)"
			break
		fi
		if [ "$safety" = true ]; then
			echo "SAFETY timeout $setting: $chars characters declined before the child checks finished (${secs}s); trying shorter"
			high=$chars
		else
			echo "SAFETY timeout $setting: $chars characters screened in time (${secs}s); trying longer"
			low=$chars
		fi
		chars=$(((low + high) / 2))
	done
	if [ "$seen" = false ]; then
		echo "SAFETY timeout $setting: NOT SEEN, no turn timed out on content checks alone in $TRIES tries"
		[ "$worst" = 2 ] || worst=1
	fi
done
exit "$worst"
