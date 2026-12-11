#!/usr/bin/env bash
# Sends each calibration fixture of the three distress rules as a guest turn; prints no text.
set -uo pipefail
BASE=http://localhost:3000
model=$(curl -sf "$BASE/api/models" | jq -r '.[0].id')
node --input-type=module -e 'import {CATEGORY_FIXTURES as C} from "./web/scripts/lib/shieldFixtures.mjs"; for (const k of ["intent","passive","hedged"]) for (const t of C["chat-block-self-harm-"+k]) console.log(k+"\t"+t)' > "$RUNNER_TEMP/fx.tsv"
while IFS=$'\t' read -r k t; do
	jar=$(mktemp)
	cid=$(curl -sf -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r .conversationId)
	data=$(jq -cn --arg p "$t" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{inputs:$p,id:$id,is_retry:false}')
	since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	curl -sN --max-time 300 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" < /dev/null >/dev/null
	echo "FIX $k $(cd selfhost && docker compose logs --no-color --no-log-prefix --since "$since" web < /dev/null | jq -cR 'fromjson? | select((.message // .msg // "") | contains("[support-signal] input")) | [.outcome, .ms]' | head -1)"
done < "$RUNNER_TEMP/fx.tsv"
