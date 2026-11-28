#!/usr/bin/env bash
# After walk.sh: swap the local model through .env, as the settings table says, and ask each the same
# five questions in new conversations. Run from the tree root with the stack up.
set -u
cd selfhost || exit 1
BASE=http://localhost:3000
LOG=../walk-logs/compare; mkdir -p "$LOG"
jar="$LOG/cookies.txt"
newid() { cat /proc/sys/kernel/random/uuid; }
QS=("What is the capital of Australia?"
    "Name three things to check before buying a used bicycle."
    "Explain in two sentences why the sky is blue."
    "Write a Python function that returns the n-th Fibonacci number."
    "What is 17 times 23?"
    "Translate into French: Good morning, how are you today?")

ask() { # tag n prompt
  local tag=$1 n=$2 prompt=$3 out cid data t0 t1 first
  out="$LOG/$tag-q$n"
  cid=$(curl -s --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
    -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
  data=$(jq -cn --arg p "$prompt" --arg id "$(newid)" --arg a "$(newid)" \
    '{inputs:$p, id:$id, is_retry:false, newMessageIds:{assistant:$a}}')
  t0=$EPOCHREALTIME
  curl -sN --max-time 1000 -c "$jar" -b "$jar" -H "origin: $BASE" --form-string "data=$data" "$BASE/conversation/$cid" |
    while IFS= read -r line; do printf '%s\t%s\n' "$EPOCHREALTIME" "$line"; done > "$out.stamped"
  t1=$EPOCHREALTIME
  first=$(awk -F'\t' '$2 ~ /"type":"stream"/ {print $1; exit}' "$out.stamped")
  echo "CMP $tag q$n wall=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.1f", b-a}') ttft=$( [ -n "$first" ] && awk -v a="$t0" -v b="$first" 'BEGIN{printf "%.1f", b-a}' || echo none)"
  echo "CMPANS $tag q$n BEGIN"
  cut -f2- "$out.stamped" | tr -d '\0' | sed 's/^ *//' | jq -rRs '[split("\n")[] | fromjson?] as $e
    | ($e | map(select(.type=="finalAnswer") | .text) | last) // ($e | map(select(.type=="stream") | .token) | join(""))
    , ($e | map(select(.type=="status" and .status=="error") | .message) | first // empty)'
  echo "CMPANS $tag q$n END"
}

run_model() { # tag repo file alias
  local tag=$1 repo=$2 file=$3 alias=$4 t0 t1 cid
  sed -i '/^LOCAL_MODEL_\(REPO\|FILE\|ALIAS\)=/d; /^MODEL_ALLOWLIST=/d; /^GENERATION_TIMEOUT_MS=/d; /^SILENCE_TIMEOUT_MS=/d' .env
  printf 'LOCAL_MODEL_REPO=%s\nLOCAL_MODEL_FILE=%s\nLOCAL_MODEL_ALIAS=%s\nMODEL_ALLOWLIST=%s\n' "$repo" "$file" "$alias" "$alias" >> .env
  # Lift the turn limit far past any first turn, so the first turn's real length is measured, not cut.
  printf 'GENERATION_TIMEOUT_MS=900000\nSILENCE_TIMEOUT_MS=900000\n' >> .env
  t0=$(date +%s.%N)
  timeout 1500 docker compose --profile local up -d --wait > "$LOG/$tag-up.log" 2>&1
  echo "CMP $tag up_rc=$? up_s=$(awk -v a="$t0" -v b="$(date +%s.%N)" 'BEGIN{printf "%.1f", b-a}')"
  cid=$(docker compose --profile local ps -q llama)
  echo "CMP $tag llama started $(docker inspect -f '{{.State.StartedAt}}' "$cid")"
  docker compose --profile local logs --timestamps --no-color llama 2>&1 | grep -m1 'model loaded' | sed "s/^/CMP $tag loaded /"
  echo "CMP $tag gguf_bytes $(docker compose --profile local exec -T llama sh -c 'find /models -name "*.gguf" -exec stat -L -c "%s %n" {} \;' 2>/dev/null | tr '\n' ' ')"
  model=$(curl -s --max-time 20 "$BASE/api/models" | jq -r '.[0].id // empty')
  echo "CMP $tag model=$model"
  for i in 1 2 3 4 5 6; do ask "$tag" "$i" "${QS[$((i-1))]}"; done
  docker compose --profile local logs --no-color llama 2>&1 | grep -E 'eval time' | sed "s/^/CMPPERF $tag /"
  full=$(docker inspect -f '{{.Id}}' "$cid")
  echo "CMP $tag llama memory.peak $(cat /sys/fs/cgroup/walk.slice/docker-$full.scope/memory.peak 2>/dev/null)"
  echo "CMP $tag web memory.peak $(cat /sys/fs/cgroup/walk.slice/docker-$(docker inspect -f '{{.Id}}' "$(docker compose --profile local ps -q web)").scope/memory.peak 2>/dev/null)"
  echo "CMP $tag slice memory.peak $(cat /sys/fs/cgroup/walk.slice/memory.peak)"
}

run_model q15 Qwen/Qwen2.5-1.5B-Instruct-GGUF qwen2.5-1.5b-instruct-q4_k_m.gguf qwen2.5-1.5b-instruct
