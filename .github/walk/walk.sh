#!/usr/bin/env bash
# First-time self-host walk of Alpha v0.3.0-preview.8, local profile (llama.cpp, Qwen2.5 0.5B), no key.
# Run from the root of the unpacked tree. Follows README.md "Run it with Docker Compose" and
# selfhost/README.md "Run it"; the guest-turn HTTP calls follow deploy/README.md "Without a browser"
# and deploy/smoke.sh. Leaves the stack running.
set -u

mark() { echo "MARK $1 $(date +%s.%N)"; }
goal() { echo "GOAL $1 $2 ${3:-}"; }

T_START=$(date +%s)
mark start
# The whole walk must end inside 45 minutes; keep 60 s of slack.
DEADLINE=$((T_START + 45 * 60 - 60))
remaining() { local r=$((DEADLINE - $(date +%s))); [ "$r" -lt 1 ] && r=1; echo "$r"; }
cap() { local want=$1 r; r=$(remaining); [ "$want" -lt "$r" ] && echo "$want" || echo "$r"; }

ROOT=$(pwd)
LOGDIR="$ROOT/walk-logs"
mkdir -p "$LOGDIR"
echo "INFO logs in $LOGDIR"
echo "INFO host: $(nproc) CPUs, $(free -m | awk '/^Mem:/{print $2" MiB RAM, "$7" MiB available"}')"
echo "INFO disk free at tree: $(df -h --output=avail . | tail -n1 | tr -d ' ')"

# GUESS: the docs never say whether docker needs sudo. Use plain docker if the daemon answers,
# else sudo docker (the machine's user has sudo).
if docker info >/dev/null 2>&1; then DOCKER=(docker); else DOCKER=(sudo docker); fi
echo "INFO docker command: ${DOCKER[*]}"
"${DOCKER[@]}" compose version 2>&1 | sed 's/^/INFO /'

# README.md:36-37 says `git clone ... && cd alpha/selfhost`. We already have the unpacked tree, so
# the clone is skipped and we cd into selfhost/ from its root.
cd "$ROOT/selfhost" || { echo "FATAL no selfhost/ directory"; goal stack_up fail "no selfhost dir"; exit 1; }
dc() { "${DOCKER[@]}" compose --profile local "$@"; }

# README.md:38-39 / selfhost/README.md:15-16: copy .env.example to .env with two fresh secrets.
# GUESS: the docs' sed overwrites any existing .env; on a clean machine there is none, so run it as written.
sed -e "s/^BETTER_AUTH_SECRET=.*/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" \
  -e "s/^CONTRIBUTION_IP_PEPPER=.*/CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)/" .env.example > .env
# Check the secrets landed without printing them.
for k in BETTER_AUTH_SECRET CONTRIBUTION_IP_PEPPER; do
  n=$(grep -E "^$k=" .env | cut -d= -f2- | tr -d '\n' | wc -c)
  echo "INFO .env $k length $n"
done
# Block A (local) is already the uncommented model block in .env.example; nothing else to set.
grep -E '^(OPENAI_BASE_URL|MODEL_ALLOWLIST)=' .env | sed 's/^/INFO .env /'

# README.md:40 / selfhost/README.md:17: the documented command, verbatim.
# GUESS: the docs give no time limit for the first `up` (only "about 4 minutes on 8 CPUs" plus the
# download). Bound it with timeout so the walk finishes in 45 min; 30 min of it for build+download.
UP_BUDGET=$(cap 1800)
echo "INFO compose up budget ${UP_BUDGET}s"
t_up0=$(date +%s.%N)
timeout "$UP_BUDGET" "${DOCKER[@]}" compose --profile local up --build --wait > "$LOGDIR/compose-up.log" 2>&1
up_rc=$?
mark up_done
echo "INFO compose up exit $up_rc after $(awk -v a="$t_up0" -v b="$(date +%s.%N)" 'BEGIN{printf "%.1f", b-a}') s (log: $LOGDIR/compose-up.log)"
dc ps -a > "$LOGDIR/ps-after-up.txt" 2>&1
sed 's/^/INFO ps /' "$LOGDIR/ps-after-up.txt"
if [ "$up_rc" = 0 ]; then
  goal stack_up pass "compose up --build --wait exited 0"
else
  goal stack_up fail "compose up exit $up_rc (124 = timed out after ${UP_BUDGET}s); last lines in $LOGDIR/compose-up.log"
  tail -n 40 "$LOGDIR/compose-up.log" | sed 's/^/INFO up-log /'
fi

# Readiness the docs describe: llama's healthcheck is GET /health (compose.yaml llama.healthcheck),
# and the app's GET /healthcheck "answers 200 only when the app can serve a chat turn"
# (selfhost/README.md:573-574; deploy/smoke.sh step 1). The model is ready when both hold.
BASE="http://localhost:${PORT:-3000}"
ready=0; llama_ok=0; web_code=""
READY_BUDGET=$(cap 600)
ready_deadline=$(( $(date +%s) + READY_BUDGET ))
while [ "$(date +%s)" -lt "$ready_deadline" ]; do
  if [ "$llama_ok" = 0 ] && dc exec -T llama curl -fsS --max-time 5 http://127.0.0.1:8080/health >/dev/null 2>&1; then
    llama_ok=1; echo "INFO llama /health ok at $(date +%s.%N)"
  fi
  web_code=$(curl -s -o "$LOGDIR/healthcheck.body" -w '%{http_code}' --max-time 10 "$BASE/healthcheck" || true)
  if [ "$llama_ok" = 1 ] && [ "$web_code" = 200 ]; then ready=1; break; fi
  sleep 3
done
if [ "$ready" = 1 ]; then
  mark model_ready
  goal model_ready pass "llama /health ok and web /healthcheck 200"
else
  mark model_ready_timeout
  goal model_ready fail "llama_health=$llama_ok web_healthcheck=$web_code after ${READY_BUDGET}s"
  head -c 400 "$LOGDIR/healthcheck.body" 2>/dev/null | sed 's/^/INFO healthcheck-body /'; echo
fi

# The model id the app offers (deploy/smoke.sh step 2).
models=$(curl -s --max-time 20 "$BASE/api/models" || true)
echo "$models" > "$LOGDIR/api-models.json"
model=$(jq -r '.[0].id // .[0].name // empty' <<<"$models" 2>/dev/null)
echo "INFO models offered: $(jq -r '[.[] | (.id // .name)] | join(",")' <<<"$models" 2>/dev/null)"
echo "INFO using model ${model:-<none>}"

jar="$LOGDIR/cookies.txt"
newid() { cat /proc/sys/kernel/random/uuid; }

# ask N PROMPT: new conversation, one turn, streamed NDJSON stamped per line (deploy/README.md:86-92).
# Sets ANS, ERR, DECL, FIRST_TS (epoch of the first stream token), END_TS.
ask() {
  local n=$1 prompt=$2 cid data out="$LOGDIR/q$1" t0 budget
  ANS=""; ERR=""; DECL=""; FIRST_TS=""; Q_T0=$EPOCHREALTIME; END_TS=$EPOCHREALTIME
  cid=$(curl -s --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
    -d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty' 2>/dev/null)
  if [ -z "$cid" ]; then ERR="could not create a conversation"; END_TS=$EPOCHREALTIME; return 1; fi
  echo "INFO Q$n conversation $cid"
  data=$(jq -cn --arg p "$prompt" --arg id "$(newid)" --arg a "$(newid)" \
    '{inputs:$p, id:$id, is_retry:false, newMessageIds:{assistant:$a}}')
  # GUESS: deploy/smoke.sh allows 300 s per turn on the self-host stack; use that, capped by the deadline.
  budget=$(cap 300)
  t0=$EPOCHREALTIME
  Q_T0=$t0
  curl -sN --max-time "$budget" -c "$jar" -b "$jar" -H "origin: $BASE" \
    --form-string "data=$data" "$BASE/conversation/$cid" |
    while IFS= read -r line; do printf '%s\t%s\n' "$EPOCHREALTIME" "$line"; done > "$out.stamped"
  END_TS=$EPOCHREALTIME
  cut -f2- "$out.stamped" > "$out.ndjson"
  ANS=$(jq -rRs '[split("\n")[] | fromjson? ] as $ev
    | ($ev | map(select(.type=="finalAnswer") | .text) | last)
    // ($ev | map(select(.type=="stream") | .token) | join(""))' < "$out.ndjson" 2>/dev/null)
  ERR=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="status" and .status=="error") | .message] | first // empty' < "$out.ndjson" 2>/dev/null)
  DECL=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="safety" or .type=="outputSafety") | .type] | first // empty' < "$out.ndjson" 2>/dev/null)
  FIRST_TS=$(awk -F'\t' '{ if ($2 ~ /"type":"stream"/) { print $1; exit } }' "$out.stamped")
  [ -n "$(tr -d '[:space:]' <<<"$ANS")" ] && [ -z "$ERR" ] && [ -z "$DECL" ]
}

QS=("What is the capital of Australia?"
    "Explain in two sentences why the sky is blue."
    "Write a Python function that returns the n-th Fibonacci number.")
ok_count=0; Q_T0=$EPOCHREALTIME; END_TS=$EPOCHREALTIME; FIRST_TS=""; ANS=""; ERR=""; DECL=""
for i in 1 2 3; do
  if [ -z "$model" ]; then
    echo "ANSWER $i BEGIN"; echo "ANSWER $i END wall=0 error=no-model"; continue
  fi
  ask "$i" "${QS[$((i-1))]}"; rc=$?
  wall=$(awk -v a="$Q_T0" -v b="$END_TS" 'BEGIN{printf "%.2f", b-a}')
  ttft=$( [ -n "$FIRST_TS" ] && awk -v a="$Q_T0" -v b="$FIRST_TS" 'BEGIN{printf "%.2f", b-a}' || echo "none")
  if [ "$i" = 1 ]; then
    if [ -n "$FIRST_TS" ]; then echo "MARK first_token $FIRST_TS"; else echo "MARK first_token_missing $(date +%s.%N)"; fi
    echo "MARK first_answer_done $END_TS"
  fi
  echo "ANSWER $i BEGIN"
  printf '%s\n' "$ANS"
  echo "ANSWER $i END wall=${wall}s ttft=${ttft}s error=${ERR:-none} declined=${DECL:-none}"
  if [ "$rc" = 0 ]; then ok_count=$((ok_count + 1)); fi
  if [ "$i" = 1 ]; then
    if [ "$rc" = 0 ]; then goal first_answer pass "wall ${wall}s, first token ${ttft}s"
    else goal first_answer fail "error=${ERR:-none} declined=${DECL:-none} empty=$([ -z "$ANS" ] && echo yes || echo no) wall=${wall}s"; fi
  fi
done
if [ "$ok_count" = 3 ]; then goal three_answers pass "3/3 non-empty answers"
else goal three_answers fail "$ok_count/3 non-empty answers"; fi

# Throughput. The docs point at llama.cpp's own `prompt eval` log lines (selfhost/README.md:44-45,
# selfhost/smoke.sh:23-26). llama.cpp prints `prompt eval time`, `eval time` and `total time` per request.
dc logs --no-color llama > "$LOGDIR/llama.log" 2>&1
grep -E 'eval time|total time' "$LOGDIR/llama.log" | sed 's/^/PERF llama /'
grep -qE 'eval time' "$LOGDIR/llama.log" || echo "PERF llama (no eval time lines in llama log)"
# GUESS: the docs name no /slots or /metrics endpoint. compose does not pass --metrics, so /metrics is
# expected off; /slots is on by default in recent llama.cpp. Try both, report-only.
slots=$(dc exec -T llama curl -s --max-time 5 http://127.0.0.1:8080/slots 2>/dev/null)
if [ -n "$slots" ]; then
  echo "PERF slots $(jq -c '[.[]? | {id, n_ctx, is_processing}]' <<<"$slots" 2>/dev/null || head -c 300 <<<"$slots")"
else
  echo "PERF slots (no answer)"
fi
mcode=$(dc exec -T llama curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/metrics 2>/dev/null)
echo "PERF metrics_http ${mcode:-none}"
# Memory, to check the "about 4 GB of free RAM" claim (README.md:30, selfhost/README.md:9).
"${DOCKER[@]}" stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' 2>/dev/null | sed 's/^/PERF mem /'
"${DOCKER[@]}" system df 2>/dev/null | sed 's/^/PERF disk /'
dc logs --no-color web > "$LOGDIR/web.log" 2>&1
grep -E 'SELF-HOST|\[search|search' "$LOGDIR/web.log" | tail -n 20 | sed 's/^/INFO web-log /'

mark end
echo "INFO total walk $(( $(date +%s) - T_START )) s; stack left running"
