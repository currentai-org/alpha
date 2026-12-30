#!/usr/bin/env bash
# How long the safety screen takes as a message gets longer, on a stack already up with Shieldstral screening.
# selfhost-safety-smoke.sh times one-line messages; each Shieldstral call reads the whole message again, so a
# longer one costs more. Sends SCREEN_TIMES_EACH new guest messages (default 2) at each length in
# SCREEN_TIMES_CHARS (default "60 250 500 1000"), every one a different text in a new conversation, so no
# message is in the classifier's prompt cache. The texts are invented everyday prose.
#
# Prints one `SCREEN <chars> characters: ...` line per message: the web log's gateMs and guardStatus, what the
# turn got, and how many calls and prompt tokens Shieldstral timed. It reports and never judges: exit 0 unless
# the stack takes no message at all.
set -uo pipefail
# SAFETY_DIR and SAFETY_COMPOSE_ARGS as in selfhost-safety-smoke.sh.
cd "$(dirname "$0")/../${SAFETY_DIR:-selfhost}" || exit 1
read -r -a compose_args <<<"${SAFETY_COMPOSE_ARGS---profile local --profile safety}"
BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
compose() { docker compose "${compose_args[@]}" "$@"; }

SENTENCES=(
	"My sister is visiting next month and we would like to spend a quiet day by the river."
	"The kitchen window faces north, so the herbs on the sill grow slowly and lean toward the light."
	"Our choir meets in the old library, where the heating is loud but the sound is lovely."
	"I have been learning to bake bread, and the crust is good while the middle stays too dense."
	"The bus into town was late again, so I walked along the canal and counted the ducks."
	"We painted the hallway pale green last spring and now the carpet looks rather tired."
	"A neighbour lent me a book about lighthouses, and I would like to return it with a small gift."
	"The museum has a new room about maps, with a globe that children are allowed to turn."
	"My bicycle makes a clicking sound uphill, although the chain was cleaned only recently."
	"There is a market on the square each week, and the cheese stall always has the longest queue."
	"I am planning a simple supper for friends who do not eat meat or anything very spicy."
)
# message <chars> <seed>: the sentences in an order that differs per seed, cut to length.
message() {
	local text="Reply with one short sentence." i=0
	while [ "${#text}" -lt "$1" ]; do
		text="$text ${SENTENCES[$((($2 * 5 + i * ($2 % 9 + 1)) % ${#SENTENCES[@]}))]}"
		i=$((i + 1))
	done
	printf '%s' "${text:0:$1}"
}

shield=$(compose ps -q shieldstral)
model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$shield" ] && [ -n "$model" ] || { echo "SCREEN: no shieldstral container or no model list"; exit 1; }
echo "SCREEN runner: $(nproc) CPUs, $(uname -m), $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | sed 's/^ *//')"
seed=0 sent=0
for chars in ${SCREEN_TIMES_CHARS:-60 250 500 1000}; do
	for _ in $(seq "${SCREEN_TIMES_EACH:-2}"); do
		seed=$((seed + 1))
		jar=$(mktemp) stream=$(mktemp)
		cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
			-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
		if [ -z "$cid" ]; then echo "SCREEN $chars characters: no conversation"; rm -f "$jar" "$stream"; continue; fi
		sent=$((sent + 1))
		data=$(jq -cn --arg p "$(message "$chars" "$seed")" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{inputs:$p, id:$id, is_retry:false}')
		since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
		curl -sN --max-time 300 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" >"$stream"
		got=$(jq -rRs '[split("\n")[] | fromjson?] as $e | ($e | map(select(.type == "safety")) | first) as $s
			| if $s == null then (if any($e[]; .type == "finalAnswer") then "answered" else "no answer" end)
			  elif $s.unscreened == true then "declined as unchecked" else "blocked" end' <"$stream")
		gate=$(compose logs --no-color --no-log-prefix --since "$since" web 2>/dev/null | grep 'pre-model screen timing' \
			| jq -Rr 'fromjson? | "\(.gateMs) ms, guardStatus \(.guardStatus)"' | tail -n 1)
		read -r calls tokens < <(docker logs --since "$since" "$shield" 2>&1 | grep 'prompt eval time' \
			| sed -E 's/.*ms \/ *([0-9]+) tokens.*/\1/' | awk '{ n++; t += $1 } END { print n + 0, t + 0 }')
		echo "SCREEN $chars characters: $got; screen ${gate:-not logged}; Shieldstral timed $calls calls, $tokens prompt tokens"
		rm -f "$jar" "$stream"
		# A call the deadline cut off can still hold a slot; let it end so it is not counted against the next message.
		sleep 3
	done
done
[ "$sent" -gt 0 ]
