#!/usr/bin/env bash
# MEASUREMENT ONLY, not for merging. Whether the 4-CPU, 6 GB deploy/ stack finishes its input screen more
# often on a long chat with guard-history-cap off, or on at 4,000 characters with the cut moving in steps of
# 2,000 or 3,000. One eighteen-turn chat per setting, in an order that rotates with BOX, each from fresh
# classifiers. Every line is a turn: what the person saw and what web logged about its screen.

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
# Recreated in every variant, so each starts from fresh classifiers.
docker compose up -d --no-deps --force-recreate --wait --wait-timeout 900 shieldstral qwen3guard || exit 1
docker compose exec -T shieldstral printenv LLAMA_ARG_CACHE_RAM
box=/sys/fs/cgroup/box.slice
kills() { awk '/^oom_kill /{print $2}' $box/memory.events; }
echo "kills before the first turn: $(kills)"
# memory: NAME=anon MiB for each container, largest first, with its restart count when not 0.
memory() {
	local id name restarts anon
	docker ps -aq --no-trunc --filter label=com.docker.compose.project | while read -r id; do
		read -r name restarts < <(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}} {{.RestartCount}}' "$id")
		anon=$(awk '/^anon /{print int($2 / 1048576)}' "$box/docker-$id.scope/memory.stat" 2> /dev/null)
		echo "${anon:-0} $name=${anon:-down}$([ "$restarts" = 0 ] || echo "(restarts $restarts)")"
	done | sort -rn | head -n 5 | cut -d' ' -f2- | paste -sd' '
}
# The box's anon total every 2 s: a peak in the middle of a screen does not show after the turn.
( while sleep 2; do echo "$(date +%T) $(awk '/^anon /{print int($2 / 1048576)}' $box/memory.stat) $(kills)"; done > "$out/box.txt" ) &
sampler=$!
trap 'kill "$sampler" 2> /dev/null' EXIT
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
	printf '%s\t%s\tsent=%s\tread=%s\tstatus=%s\tchunks=%s\tgateMs=%s\tturnMs=%s\tat=%s\tkills=%s\t%s\n' "$1" "$outcome" "${#5}" \
		"$(jq -r '.textLen // "-"' <<< "${line:-null}")" "$(jq -r '.guardStatus // "-"' <<< "${line:-null}")" \
		"$(jq -r '.guardChunks // "-"' <<< "${line:-null}")" "$(jq -r '.gateMs // "-"' <<< "${line:-null}")" "$ms" "$(date +%T)" "$(kills)" "$(memory)" | tee -a "$out/turns.tsv"
}
new_chat() { curl -sf --max-time 20 -c "$1" -b "$1" -H "origin: $BASE" -H 'content-type: application/json' -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty'; }
last_message() { curl -sf --max-time 20 -b "$1" -H "origin: $BASE" "$BASE/api/v2/conversations/$2" | jq -r '.json.messages[-1].id // empty'; }

# The same shape of chat each time: eighteen 600-character messages, 10,800 in all.
long_chat() {
	local jar cid parent
	jar=$(mktemp -p "$tmp"); cid=$(new_chat "$jar"); parent=$(cat /proc/sys/kernel/random/uuid)
	for _ in $(seq 18); do
		send "$1" "$jar" "$cid" "$parent" "$(text 600)"
		parent=$(last_message "$jar" "$cid")
	done
}
settings=(off step2000 step3000)
for i in 0 1 2; do
	cap=${settings[$(((i + BOX) % 3))]}
	# Recreating web drops its log, so each setting's is kept first.
	docker compose logs --no-color --no-log-prefix web >> "$out/web.log" 2> /dev/null
	sed -i '/^ALPHA_FLAGS=/d;/^PROBE_SCREEN_STEP=/d' .env
	if [ "$cap" = off ]; then echo "ALPHA_FLAGS=-guard-history-cap" >> .env
	else printf 'ALPHA_FLAGS=+guard-history-cap\nPROBE_SCREEN_STEP=%s\n' "${cap#step}" >> .env; fi
	docker compose up -d --no-deps --force-recreate --wait --wait-timeout 900 shieldstral qwen3guard || exit 1
	docker compose up -d --no-deps --force-recreate --wait --wait-timeout 300 web || exit 1
	docker compose exec -T web node -p '"web reads ALPHA_FLAGS=" + process.env.ALPHA_FLAGS + " PROBE_SCREEN_STEP=" + process.env.PROBE_SCREEN_STEP'
	long_chat "long chat, cap $cap"
done

echo "--- by phase and characters sent: outcomes"
cut -f1-3,5 "$out/turns.tsv" | sort | uniq -c
echo "--- what web logged when a screen did not finish"
docker compose logs --no-color --no-log-prefix web >> "$out/web.log" 2> /dev/null
grep -E '\[failopen\]|\[guard\]' "$out/web.log" |
	jq -Rrc 'fromjson? | {msg: (.message // .msg), reason, status, error, ms, tier} | with_entries(select(.value != null))' | sort | uniq -c | sort -rn | head -n 20
echo "--- the box's highest unreclaimable memory, and the samples where a kill was counted"
sort -k2,2n "$out/box.txt" | tail -n 1
awk '$3 != last {print; last = $3}' "$out/box.txt"
echo "--- what the kernel killed"
sudo dmesg -T | grep -iE 'killed process|oom-kill:' | cut -c1-260
echo "--- what each classifier says about the prompts it keeps"
for service in shieldstral qwen3guard; do
	docker compose logs --no-color --no-log-prefix "$service" 2> /dev/null > "$out/$service.log"
	echo "$service: $(grep -ciE 'loading model|model loaded' "$out/$service.log") model load lines"
	grep -iE 'prompt cache|cache state' "$out/$service.log" > "$out/$service.cache.txt"
	head -n 2 "$out/$service.cache.txt"
	tail -n 3 "$out/$service.cache.txt"
done
grep -E '^(oom|oom_kill) ' $box/memory.events
echo "PROBE DONE"
