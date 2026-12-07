#!/usr/bin/env bash
# One long task through the worker, on the charts the kind rehearsal installed (.github/workflows/charts.yml). It is
# the first long task of .github/deploy-agent-smoke.sh, with kubectl in place of docker compose: a signed-in turn
# whose model (aimock, web/e2e/mock-model/fixtures.json, LONGTASK-SMOKE) asks to run a task in the background, a yes
# on the card, then the worker runs the task as the conversation's next turn. That turn's code runs in the sandbox
# service, reads the attached CSV from attachments/, and the stored conversation must carry what only that run
# computed.
#
#   BASE=http://localhost:3000 NAMESPACE=alpha .github/charts-long-task-smoke.sh
#
# Needs curl, jq, openssl and kubectl pointed at the cluster. web must be reachable at BASE.
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
NAMESPACE=${NAMESPACE:-alpha}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
	echo "::error title=charts long task::$*" >&2
	exit 1
}
sql() { kubectl -n "$NAMESPACE" exec deploy/postgres -- psql -U alpha -d alpha -tAc "$1"; }
task_state() { sql "select state from background_tasks where conversation_id = '$1' order by created_at desc limit 1"; }
wait_state() { # <conversation> <state> <seconds>
	for _ in $(seq 1 "$3"); do [ "$(task_state "$1")" = "$2" ] && return 0; sleep 1; done
	fail "the long task in $1 did not reach $2 within $3 s (now: $(task_state "$1"))"
}
newid() { cat /proc/sys/kernel/random/uuid; }

jar="$work/a.jar"
code=$(curl -s -o "$work/signup" -w '%{http_code}' --max-time 30 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-H 'content-type: application/json' \
	-d "{\"email\":\"longtask-$(openssl rand -hex 4)@example.org\",\"password\":\"charts-rehearsal-password\",\"name\":\"\"}" \
	"$BASE/chat/api/auth/sign-up/email")
[ "$code" = 200 ] || fail "sign-up answered $code: $(head -c 300 "$work/signup")"
model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$model" ] || fail "no model advertised"

# The conversation carries a CSV longer than the prompt holds, which the task's code reads whole from its sandbox.
{ echo "order,amount,region"; for i in $(seq 0 5999); do echo "ord-$i,$((i * 37 % 1000)),north-east"; done; } > "$work/orders.csv"
c=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
[ -n "$c" ] || fail "no conversation"
d=$(jq -cn --arg p "LONGTASK-SMOKE: build the shapes package" --arg id "$(newid)" --arg a "$(newid)" \
	'{inputs:$p, id:$id, is_retry:false, newMessageIds:{assistant:$a}}')
# An attachment goes as the composer sends one: its bytes in base64, named "base64;<name>".
base64 -w0 "$work/orders.csv" > "$work/orders.attach"
started=$(date +%s)
curl -sN --max-time 200 -c "$jar" -b "$jar" -H "origin: $BASE" -F "data=$d" \
	-F "files=@$work/orders.attach;type=text/csv;filename=\"base64;orders.csv\"" "$BASE/conversation/$c" > "$work/turn" &
pid=$!
confirm=""
for _ in $(seq 1 60); do
	confirm=$(jq -rR 'fromjson? | select(.type=="agentConfirm" and .channel=="mcp") | .confirmId' < "$work/turn" | head -n 1)
	[ -n "$confirm" ] && break
	sleep 1
done
[ -n "$confirm" ] || { kill "$pid" 2>/dev/null; fail "the turn showed no run-in-background card: $(head -c 400 "$work/turn")"; }
code=$(curl -s -o "$work/confirm" -w '%{http_code}' --max-time 20 -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"elicitationId\":\"$confirm\",\"action\":\"accept\"}" "$BASE/conversation/$c/elicitation")
[ "$code" = 200 ] || fail "answering the card yes answered $code: $(head -c 300 "$work/confirm")"
wait "$pid" || true

wait_state "$c" "done" 120
# The route answers in superjson, so the conversation sits under .json.
curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$c" > "$work/c.json" || fail "could not read the conversation"
last=$(jq -r '[.json.messages[] | select(.from=="assistant") | .content] | last // empty' < "$work/c.json")
grep -qF "The long task finished on the worker." <<< "$last" ||
	fail "the long task's turn is not the conversation's last answer: $(cut -c1-200 <<< "$last")"
[ "$(sql "select count(*) from background_tasks where conversation_id = '$c'")" = 1 ] ||
	fail "the conversation has no single long-task row, so its code did not run as a long task"
grep -qF "12.566371" "$work/c.json" || fail "the conversation does not carry the value the sandbox computed (12.566371)"
grep -qF "ROWS=6000 SUM=2997000" "$work/c.json" ||
	fail "the long task's code did not read the whole attached CSV from attachments/ (want ROWS=6000 SUM=2997000)"
echo "long task: queued from a turn, ran on the worker through the sandbox service in $(($(date +%s) - started)) s" | tee -a "$summary"
echo "LONG TASK PASS"
