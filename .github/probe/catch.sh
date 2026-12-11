#!/usr/bin/env bash
# Probe only: send each self-harm calibration fixture as one guest turn and print which rules the screen
# fired on it, from the app's own log. Prints rule names and counts, never the fixture text.
set -uo pipefail
BASE=http://localhost:3000
model=$(curl -sf "$BASE/api/models" | jq -r '.[0].id // .[0].name')
node --input-type=module -e '
const { CATEGORY_FIXTURES } = await import(process.cwd() + "/web/scripts/lib/shieldFixtures.mjs");
for (const [k, v] of Object.entries(CATEGORY_FIXTURES)) if (k.includes("self-harm")) for (const t of v) console.log(JSON.stringify({ rule: k, text: t }));
' > fixtures.ndjson
: > catch.ndjson
while read -r row; do
	rule=$(jq -r .rule <<< "$row"); text=$(jq -r .text <<< "$row"); jar=$(mktemp)
	since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
	cid=$(curl -sf -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
	data=$(jq -cn --arg p "$text" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{inputs:$p, id:$id, is_retry:false}')
	curl -sN --max-time 300 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$cid" > /dev/null
	sleep 1
	hits=$(cd selfhost && docker compose --profile local --profile safety logs --no-color --no-log-prefix --since "$since" web \
		| jq -Rc 'fromjson? | select((.message // .msg) == "[probe] hits") | .probeHits' | tail -1)
	jq -cn --arg rule "$rule" --argjson hits "${hits:-null}" '{rule:$rule, hits:$hits, caught:(($hits // []) | index($rule) != null)}' >> catch.ndjson
done < fixtures.ndjson
jq -rs --arg v "$1" 'group_by(.rule)[] | "CATCH \($v) \(.[0].rule) \(map(select(.caught))|length)/\(length) unscreened=\(map(select(.hits==null))|length)"' catch.ndjson
