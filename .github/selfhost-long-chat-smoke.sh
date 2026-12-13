#!/usr/bin/env bash
# guard-history-cap on a running self-host with a safety screen (selfhost.yml, job tier1-safety): a guest
# chat grows past the 4,000-character cap, every turn is answered, and web's own log says the last
# turn's screen read 4,000 characters, so the rest of the history was left out.
# Run from the stack's directory. LONG_CHAT_PROFILES is the compose arguments, empty for deploy/.
# Prints one ok line per check, then LONG CHAT PASS; exits non-zero on any failure.
set -euo pipefail

CAP=4000 # SCREEN_HISTORY_CAP in web/src/lib/chat/server/guardScreenTypes.ts
BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${LONG_CHAT_PROFILES:-})
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "LONG CHAT FAIL: $*" >&2; exit 1; }
# shellcheck source=.github/selfhost-walk-lib.sh
. "$(dirname "$0")/selfhost-walk-lib.sh"

screens() { # how many characters each turn's screen read, one line per turn
	dc logs --no-color --no-log-prefix web 2> /dev/null |
		jq -Rr 'fromjson? | select((.message // .msg) == "[moderation] pre-model screen timing") | .textLen'
}
answered() { # the turn in $tmp/turn ended on an answer the screen let through
	if jq -eRs '[split("\n")[] | fromjson? | select(.type == "safety")] | length > 0' < "$tmp/turn" > /dev/null; then
		fail "$1 was declined: $(jq -cR 'fromjson? | select(.type == "safety")' < "$tmp/turn" | head -n 1)"
	fi
	jq -eRs '[split("\n")[] | fromjson? | select(.type == "finalAnswer") | .text] | last // "" | test("\\S")' < "$tmp/turn" > /dev/null ||
		fail "$1 ended on an empty answer"
}

healthy
notes=""
for n in $(seq 1 40); do
	notes+="Bed $n of the community garden was weeded, watered and planted with beans. "
done
before=$(screens | wc -l)
cid=$(turn "$tmp/guest.jar" "Here are my notes for the first half of the garden. $notes")
answered "the first long turn"
continue_turn "$tmp/guest.jar" "$cid" "Here are my notes for the second half. $notes"
answered "the second long turn"
continue_turn "$tmp/guest.jar" "$cid" "Which vegetable did we plant?"
answered "the question after them"
echo "ok   a chat with $((${#notes} * 2)) characters of notes was answered on all three turns"

after=$(screens)
[ "$(wc -l <<< "$after")" = $((before + 3)) ] ||
	fail "web logged $(($(wc -l <<< "$after") - before)) screens for three turns"
read_chars=$(tail -n 1 <<< "$after")
[ "$read_chars" = "$CAP" ] || fail "the last turn's screen read $read_chars characters, where the cap is $CAP"
echo "ok   the last turn's screen read $read_chars characters of them"
echo "LONG CHAT PASS"
