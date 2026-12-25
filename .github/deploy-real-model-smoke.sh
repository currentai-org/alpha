#!/usr/bin/env bash
# The one-key install, for real: deploy/setup.sh with only a Mistral key, deploy/compose.yaml as it writes
# it, and Mistral's API as the model. Nothing is mocked.
#
#   - setup.sh runs with ALPHA_KEYS=mistral and the answers it offers first (uploads checked by the
#     explicit-image screen), and the stack comes up from the .env it wrote;
#   - a person signs up, signs out and signs in with a password;
#   - as that member, deploy/smoke.sh gets an answer to a plain question, and then one that searched the
#     web and cites a source, with neither Wikimedia nor arXiv refusing this cloud host (403, 429);
#   - asked for a long task, which this install has no sandbox to run, the answer names the operator's Code sandbox;
#   - a turn with a document attached is answered from a fact only that document holds.
#
#   MISTRAL_API_KEY=... .github/deploy-real-model-smoke.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# TASK_MODEL_UNSET=1 drops the TASK_MODEL line setup.sh writes, so side calls and the support check run on
# the first model the list offers, as on a provider self-host where the operator left it unset.
#
# Spend: four turns, plus the side calls they make (a title, whether to search) on Mistral Small. Every
# turn's tokens come from web's "[usage] token accounting" log lines and are priced at
# PRICE_IN_USD_PER_M and PRICE_OUT_USD_PER_M, set above Mistral Large's list price so the figure is a
# ceiling; side calls log no usage, and the cap leaves room for them. A run whose priced turns pass
# SPEND_CAP_USD ($0.25 unless set) fails, and every run prints its figure.
#
# It writes deploy/.env and deploy/config/, and takes the stack down with its volumes at the end, so never
# run it on a host whose deploy/ stack is real. Needs docker compose, curl, jq and openssl.
set -euo pipefail
: "${MISTRAL_API_KEY:?set MISTRAL_API_KEY to a Mistral key}"
PRICE_IN_USD_PER_M=${PRICE_IN_USD_PER_M:-2}
PRICE_OUT_USD_PER_M=${PRICE_OUT_USD_PER_M:-6}
SPEND_CAP_USD=${SPEND_CAP_USD:-0.25}
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
[ ! -e config/models.json ] || { echo "deploy/config/models.json exists; refusing to overwrite it" >&2; exit 2; }
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
work=$(mktemp -d)
BASE=http://localhost:3000

fail() {
	echo "::error title=one-key install, real model::$*" >&2
	exit 1
}
cleanup() {
	code=$?
	cd "$root/deploy"
	if [ "$code" != 0 ]; then
		docker compose ps -a >&2 || true
		docker compose logs --no-color --tail 80 web >&2 || true
	fi
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env config/models.json
	rm -rf "$work"
	exit "$code"
}
trap cleanup EXIT

ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY="$MISTRAL_API_KEY" ALPHA_UPLOADS=screen \
	./setup.sh < /dev/null > "$work/setup.log" 2>&1 || { cat "$work/setup.log" >&2; fail "setup.sh failed"; }
grep -qx 'OPENAI_BASE_URL=https://api.mistral.ai/v1' .env || fail "setup.sh did not point chat at Mistral's API"
echo "setup.sh wrote: $(grep -E '^(COMPOSE_PROFILES|OPENAI_BASE_URL|TASK_MODEL)=' .env | tr '\n' ' ')" | tee -a "$summary"
if [ "${TASK_MODEL_UNSET:-}" = 1 ]; then
	sed -i '/^TASK_MODEL=/d' .env
	! grep -q '^TASK_MODEL=' .env || fail "TASK_MODEL is still set in .env"
	echo "TASK_MODEL removed from .env: side calls run on the first listed model" | tee -a "$summary"
fi

started=$(date +%s)
docker compose up -d --wait --wait-timeout 900
echo "stack up in $(($(date +%s) - started)) s" | tee -a "$summary"

# Sign-in: sign up, drop the cookie, sign in again with the password.
jar="$work/jar"
email="real-model-$(date +%s)@example.org"
password="member-$(cat /proc/sys/kernel/random/uuid)"
setup_code() { ./first-sign-up-code.sh .env; } # the first account's setup code
auth() { # PATH BODY
	local code
	code=$(curl -s -o "$work/auth" -w '%{http_code}' --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" \
		-H "x-alpha-setup-code: $(setup_code)" -H 'content-type: application/json' -d "$2" "$BASE/chat/api/auth/$1")
	[ "$code" = 200 ] || fail "$1 answered HTTP $code: $(head -c 300 "$work/auth")"
}
auth sign-up/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p, name:"Member"}')"
: > "$jar"
auth sign-in/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p}')"
grep -q 'session_token' "$jar" || fail "signing in set no session cookie"
echo "ok   a member signed up, and signed in again with the password" | tee -a "$summary"

# Chat, then web search, through the operator's own smoke, as the member.
SMOKE_CHAT_PATH='' SMOKE_JAR="$jar" ./smoke.sh | tee "$work/chat.log" || fail "the chat turn failed: $(tail -n 3 "$work/chat.log")"
echo "chat: $(grep -m1 '^ok   answer' "$work/chat.log" | cut -c1-200)" | tee -a "$summary"
SMOKE_CHAT_PATH='' SMOKE_JAR="$jar" SMOKE_WEB_SEARCH=always ./smoke.sh | tee "$work/search.log" ||
	fail "the web search turn failed: $(tail -n 3 "$work/search.log")"
echo "web search: $(grep -m1 '^ok   cited' "$work/search.log")" | tee -a "$summary"
grep -E '^ +\[[0-9]+\] ' "$work/search.log" | tee -a "$summary"
# Wikimedia and arXiv refuse requests from cloud hosts that do not follow their API policy (429, 403).
# This runner is a cloud host, so a refusal of either here is the one a cloud self-host would see.
docker compose logs --no-color --no-log-prefix web 2>/dev/null |
	jq -cR 'fromjson? | objects | select(((.message // .msg) // "") | startswith("[search] engine failed"))' \
	> "$work/engines-failed.jsonl" || true
failed=$(jq -rs 'map("\(.engine) \(.status // .errName // "error")") | join(", ")' "$work/engines-failed.jsonl")
echo "search engines that failed: ${failed:-none}" | tee -a "$summary"
# Only a refusal fails the run: a slow engine timing out is not what a cloud host gets refused for.
refused=$(jq -rs 'map(select((.engine | test("^(wikipedia|wikinews|arxiv)")) and (.status == 403 or .status == 429))) | length' \
	"$work/engines-failed.jsonl")
[ "$refused" -eq 0 ] || fail "Wikimedia or arXiv refused this cloud host's search: $failed"

# This preset sets up no sandbox. A person who asks for a long task is told what would turn one on.
SMOKE_CHAT_PATH='' SMOKE_JAR="$jar" SMOKE_EXPECT='Code sandbox' \
	SMOKE_PROMPT='Can you run a long task in the background for me while I close this tab?' ./smoke.sh | tee "$work/longtask.log" ||
	fail "the long-task turn failed: $(tail -n 3 "$work/longtask.log")"
echo "long task: $(grep -m1 '^ok   answer' "$work/longtask.log" | cut -c1-300)" | tee -a "$summary"

# Upload: a document attached to a turn, as the composer sends one (its bytes in base64, named
# "base64;<name>"), holding a fact the model cannot know from anywhere else.
printf '# Port Evrin harbour notes\n\nThe harbour master of Port Evrin is Talvesh Morrow, appointed this spring.\n' > "$work/harbour.md"
base64 -w0 "$work/harbour.md" > "$work/harbour.attach"
model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$model" ] || fail "a signed-in member sees no model"
cid=$(curl -sf --max-time 20 -b "$jar" -c "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
[ -n "$cid" ] || fail "a signed-in member could not open a conversation"
d=$(jq -cn --arg id "$(cat /proc/sys/kernel/random/uuid)" \
	'{inputs:"According to the attached notes, who is the harbour master of Port Evrin? Answer in one sentence.", id:$id, is_retry:false}')
curl -sN -o "$work/upload.turn" --max-time 200 -b "$jar" -c "$jar" -H "origin: $BASE" -F "data=$d" \
	-F "files=@$work/harbour.attach;type=text/markdown;filename=\"base64;harbour.md\"" "$BASE/conversation/$cid" || true
answer=$(jq -rRs '[split("\n")[] | fromjson?] as $ev | ($ev | map(select(.type=="finalAnswer") | .text) | last)
	// ($ev | map(select(.type=="stream") | .token) | join(""))' < "$work/upload.turn")
grep -qi 'Morrow' <<< "$answer" || fail "the answer about the attached document does not name its harbour master: $(head -c 400 <<< "$answer")"
echo "ok   upload: $(tr '\n' ' ' <<< "$answer" | cut -c1-200)" | tee -a "$summary"

# Spend, from every turn's token accounting. Web's logger puts the text under "message"; "msg" is kept
# in case an older image is under test.
docker compose logs --no-color --no-log-prefix web 2>/dev/null |
	jq -cR 'fromjson? | objects | select((.message // .msg) == "[usage] token accounting")' > "$work/usage.jsonl" || true
turns=$(wc -l < "$work/usage.jsonl")
[ "$turns" -ge 4 ] || fail "web logged token accounting for $turns turns, not 4, so the spend cannot be counted"
spend=$(jq -rs --argjson pi "$PRICE_IN_USD_PER_M" --argjson po "$PRICE_OUT_USD_PER_M" \
	'(map(.promptTokens // 0) | add) as $i | (map(.completionTokens // 0) | add) as $o
	| "\($i) \($o) \((($i * $pi + $o * $po) / 1000000 * 10000 | round) / 10000)"' "$work/usage.jsonl")
read -r tin tout usd <<< "$spend"
echo "spend: $turns turns, $tin tokens in and $tout out, at most \$$usd against a cap of \$$SPEND_CAP_USD" | tee -a "$summary"
jq -en --argjson u "$usd" --argjson c "$SPEND_CAP_USD" '$u <= $c' > /dev/null ||
	fail "this run's turns cost up to \$$usd, over the \$$SPEND_CAP_USD cap"
# The support check runs beside each turn on the task model. Its outcome is reported, not gated: a
# "failed" means no model verdict arrived within the check's time limit.
docker compose logs --no-color --no-log-prefix web 2>/dev/null |
	jq -cR 'fromjson? | objects | select((.message // .msg) == "[support-signal] input")' > "$work/support.jsonl" || true
support=$(jq -rs 'group_by(.outcome) | map("\(.[0].outcome) \(length)") | join(", ")' "$work/support.jsonl")
echo "support check outcomes: ${support:-none logged}, slowest $(jq -s 'map(.ms) | max // 0' "$work/support.jsonl") ms" | tee -a "$summary"
answered=$(jq -s 'map(select(.outcome != "failed")) | length' "$work/support.jsonl")
[ "$answered" -gt 0 ] || echo "::warning title=support check::no turn's support check got a model's answer: ${support:-none logged}"
echo "ONE-KEY REAL MODEL PASS"
