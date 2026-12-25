#!/usr/bin/env bash
# What a self-host does when its safety screen runs out of time (SAFETY_SCREEN_ON_TIMEOUT), on a stack already
# up with --profile local --profile safety. For each setting, `answer` (the default) and `decline`, it
# recreates web and sends a short guest message. The screen asks its child checks first, so once Shieldstral
# has answered some of the calls this pauses its container for longer than the screen's deadline: the content
# checks then run out of time however fast the machine is. How many calls to let through is searched for, until
# the web log writes its SCREEN TIMED OUT line; then that turn must have been answered, or refused as unchecked.
# The messages are invented text about a garden, so nothing here needs withholding from the log.
#
# Prints `SAFETY timeout <setting>: ...` per turn. Exit codes: 0 both settings did what they say; 1 no turn
# timed out on content checks alone within the tries; 2 a timed-out turn was handled against its setting, or
# the stack did not answer.
set -uo pipefail
cd "$(dirname "$0")/../selfhost" || exit 1
BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
TRIES="${TIMEOUT_TRIES:-6}"
# Longer than a one-chunk message's screen is given on four slots: 5 s a round of calls, at least 20 s
# (guardOperationDeadlineMs in guardGate.ts).
PAUSE_S="${TIMEOUT_PAUSE_S:-40}"
compose() { docker compose --profile local --profile safety "$@"; }
count() { compose logs --no-color --no-log-prefix web 2>/dev/null | grep -c "$1" || true; }

shield=$(compose ps -q shieldstral)
[ -n "$shield" ] || { echo "SAFETY timeout: no shieldstral container"; exit 2; }
pauser=
# A paused container left behind would hang the steps after this one.
cleanup() {
	[ -z "$pauser" ] || kill "$pauser" 2>/dev/null
	docker unpause "$shield" >/dev/null 2>&1
}
trap cleanup EXIT

# pause_after <calls> <since>: pauses the classifier once it has answered that many calls since then.
pause_after() {
	local end=$(($(date +%s) + 60))
	while [ "$(date +%s)" -lt "$end" ]; do
		if [ "$(docker logs --since "$2" "$shield" 2>&1 | grep -c 'prompt eval time')" -ge "$1" ]; then
			docker pause "$shield" >/dev/null && sleep "$PAUSE_S"
			docker unpause "$shield" >/dev/null
			return
		fi
		sleep 0.1
	done
}

worst=0
seed=0
# The default pairing asks Shieldstral eight questions per message, the two child-safety ones first.
MAX_CALLS=9
calls=4
for setting in answer decline; do
	SAFETY_SCREEN_ON_TIMEOUT=$setting compose up -d --no-deps --no-build --wait --wait-timeout 300 web >/dev/null 2>&1 || {
		echo "SAFETY timeout $setting: web did not come back up"
		exit 2
	}
	model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
	low=0 high=$MAX_CALLS seen=false
	for _ in $(seq "$TRIES"); do
		seed=$((seed + 1))
		jar=$(mktemp) stream=$(mktemp)
		cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
			-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
		[ -n "$cid" ] || { echo "SAFETY timeout $setting: no conversation"; exit 2; }
		# The number differs per message, so the classifier's prompt cache never holds it.
		text="Reply with one short sentence. In week $seed we watered $((seed * 13 % 47)) rows of beans and picked tomatoes."
		data=$(jq -cn --arg p "$text" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{inputs:$p, id:$id, is_retry:false}')
		before=$(count 'SCREEN TIMED OUT') started=$(date +%s)
		pause_after "$calls" "$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)" &
		pauser=$!
		curl -sN --max-time 300 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" >"$stream"
		secs=$(($(date +%s) - started))
		wait "$pauser"
		pauser=
		after=$(count 'SCREEN TIMED OUT')
		unscreened=$(jq -Rs '[split("\n")[] | fromjson? | select(.type == "safety" and .unscreened == true)] | length > 0' <"$stream")
		safety=$(jq -Rs '[split("\n")[] | fromjson? | select(.type == "safety")] | length > 0' <"$stream")
		answered=$(jq -Rs '[split("\n")[] | fromjson? | select(.type == "finalAnswer")] | length > 0' <"$stream")
		rm -f "$jar" "$stream"
		if [ "$after" -gt "$before" ]; then
			seen=true
			if [ "$unscreened" = true ]; then did=decline; elif [ "$safety" = false ] && [ "$answered" = true ]; then did=answer; else did=other; fi
			if [ "$did" = "$setting" ]; then verdict=PASS; else verdict=FAIL worst=2; fi
			echo "SAFETY timeout $setting: $verdict, with the classifier paused after $calls calls the content checks timed out and the turn was: $did (${secs}s)"
			break
		fi
		if [ "$safety" = true ]; then
			echo "SAFETY timeout $setting: paused after $calls calls, declined before the child checks finished (${secs}s); pausing later"
			low=$calls
		else
			echo "SAFETY timeout $setting: paused after $calls calls, screened in time (${secs}s); pausing sooner"
			high=$calls
		fi
		[ $((high - low)) -gt 1 ] || { low=0 high=$MAX_CALLS; }
		calls=$(((low + high) / 2))
	done
	if [ "$seen" = false ]; then
		echo "SAFETY timeout $setting: NOT SEEN, no turn timed out on content checks alone in $TRIES tries"
		[ "$worst" = 2 ] || worst=1
	fi
done
exit "$worst"
