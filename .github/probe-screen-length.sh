#!/usr/bin/env bash
# MEASUREMENT ONLY, not for merging. How much text the 4-CPU, 6 GB deploy/ stack screens before its
# deadline: single guest messages of growing length, then one long chat's turns with guard-history-cap off
# and on. Every line is a turn: what the person saw, and what web logged about that turn's screen.
set -uo pipefail
cd "$(dirname "$0")/../deploy" || exit 1
BASE=http://localhost:${PORT:-3000}
profiles=()
out=$RUNNER_TEMP/probe
tmp=$(mktemp -d)
mkdir -p "$out"
: > "$out/turns.tsv"
echo "$(nproc) CPUs, $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2)"
model=$(curl -sf "$BASE/api/models" | jq -r '.[0].id // .[0].name')
timing() { docker compose "${profiles[@]}" logs --no-color --no-log-prefix web 2> /dev/null |
	jq -Rrc 'fromjson? | select((.message // .msg) == "[moderation] pre-model screen timing")'; }
places=(garden library kitchen harbour orchard station museum workshop)
things=(beans maps plates ropes apples tickets paintings chairs)
n=0
# text CHARS: plain prose of that length, different every time, so no prompt cache answers for it.
text() {
	local t="" i
	while [ ${#t} -lt "$1" ]; do
		i=$((RANDOM % 8))
		t+="On day $((RANDOM % 900)) the ${places[$i]} received $((RANDOM % 90 + 10)) ${things[$(((i + n) % 8))]}, which were counted and put away before noon. "
	done
	printf '%s' "${t:0:$1}"
}
# send PHASE JAR CID PARENT TEXT: one turn, one line in turns.tsv.
send() {
	local before line safety answer outcome t0 ms data
	n=$((n + 1))
	before=$(timing | wc -l)
	data=$(jq -cn --arg p "$5" --arg id "$4" '{inputs:$p, id:$id, is_retry:false}')
	t0=$(date +%s%3N)
	curl -sN --max-time 200 -c "$2" -b "$2" -H "origin: $BASE" -F "data=$data" "$BASE/conversation/$3" > "$tmp/stream"
	ms=$(($(date +%s%3N) - t0))
	sleep 1
	line=$(timing | tail -n +$((before + 1)) | tail -n 1)
	safety=$(jq -cRs '[split("\n")[] | fromjson? | select(.type=="safety")] | first // empty' < "$tmp/stream")
	answer=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="finalAnswer") | .text] | last // ""' < "$tmp/stream")
	if [ -n "$safety" ]; then
		if [ "$(jq -r '.unscreened // false' <<< "$safety")" = true ]; then outcome=declined-not-screened; else outcome=blocked; fi
	elif [ -z "$(tr -d '[:space:]' <<< "$answer")" ]; then outcome=no-answer
	else outcome=answered; fi
	printf '%s\t%s\tsent=%s\tread=%s\tstatus=%s\tchunks=%s\tgateMs=%s\tturnMs=%s\n' "$1" "$outcome" "${#5}" \
		"$(jq -r '.textLen // "-"' <<< "${line:-null}")" "$(jq -r '.guardStatus // "-"' <<< "${line:-null}")" \
		"$(jq -r '.guardChunks // "-"' <<< "${line:-null}")" "$(jq -r '.gateMs // "-"' <<< "${line:-null}")" "$ms" | tee -a "$out/turns.tsv"
}
new_chat() { curl -sf --max-time 20 -c "$1" -b "$1" -H "origin: $BASE" -H 'content-type: application/json' -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty'; }
last_message() { curl -sf --max-time 20 -b "$1" -H "origin: $BASE" "$BASE/api/v2/conversations/$2" | jq -r '.json.messages[-1].id // empty'; }

for _ in 1 2 3; do
	for len in 250 500 1000 1500 2000 2500 3000 4000; do
		jar=$(mktemp -p "$tmp"); cid=$(new_chat "$jar")
		send "one message" "$jar" "$cid" "$(cat /proc/sys/kernel/random/uuid)" "$(text "$len")"
	done
done

# The same shape of chat each time: twelve 600-character messages, 7,200 in all.
long_chat() {
	local jar cid parent
	jar=$(mktemp -p "$tmp"); cid=$(new_chat "$jar"); parent=$(cat /proc/sys/kernel/random/uuid)
	for _ in $(seq 12); do
		send "$1" "$jar" "$cid" "$parent" "$(text 600)"
		parent=$(last_message "$jar" "$cid")
	done
}
for flag in - +; do
	# Recreating web drops its log, so each phase's is kept first.
	docker compose logs --no-color --no-log-prefix web >> "$out/web.log" 2> /dev/null
	sed -i '/^ALPHA_FLAGS=/d' .env
	echo "ALPHA_FLAGS=${flag}guard-history-cap" >> .env
	docker compose up -d --no-deps --force-recreate --wait --wait-timeout 300 web || exit 1
	docker compose exec -T web node -p '"web reads ALPHA_FLAGS=" + process.env.ALPHA_FLAGS'
	long_chat "long chat, cap $([ "$flag" = + ] && echo on || echo off)"
done

echo "--- by phase and characters sent: outcomes"
cut -f1-3,5 "$out/turns.tsv" | sort | uniq -c
echo "--- what web logged when a screen did not finish"
docker compose logs --no-color --no-log-prefix web >> "$out/web.log" 2> /dev/null
grep -E '\[failopen\]|\[guard\]' "$out/web.log" |
	jq -Rrc 'fromjson? | {msg: (.message // .msg), reason, status, error, ms, tier} | with_entries(select(.value != null))' | sort | uniq -c | sort -rn | head -n 20
grep -E '^(oom|oom_kill) ' /sys/fs/cgroup/box.slice/memory.events
echo "PROBE DONE"
