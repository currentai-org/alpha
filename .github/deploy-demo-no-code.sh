#!/usr/bin/env bash
# The no-data demo (ALPHA_DEMO=true) runs no code, even for a member whose session began before the demo was on:
#
#   - with the demo off, a member signs up and keeps the session cookie;
#   - web is recreated with ALPHA_DEMO=true, the same member asks for a code run, and the turn is answered;
#   - web's log names the refusal ("the no-data demo runs no code", sandboxServerFor), and the answer stream
#     carries no sandbox tool call.
#
#   .github/deploy-demo-no-code.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# Run it only on a throwaway host: it writes deploy/.env, and at the end it removes the stack and its volumes.
set -euo pipefail
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
work=$(mktemp -d)
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "OPENAI_BASE_URL=http://aimock:4010/v1"
	echo "OPENAI_API_KEY=mock-model-no-key"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
} > .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml:$root/.github/deploy-demo.compose.yaml"
cleanup() {
	docker compose logs --no-color web > "${DEPLOY_DEMO_NO_CODE_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "DEMO NO CODE FAIL: $*" >&2; exit 1; }
BASE=http://localhost:3000
newid() { cat /proc/sys/kernel/random/uuid; }

ALPHA_DEMO=false docker compose up -d --wait --wait-timeout 600
jar="$work/jar"
email="demo-no-code-$(date +%s)@example.org"
body=$(jq -cn --arg e "$email" --arg p "member-$(newid)" '{email:$e, password:$p, name:"Member"}')
code=$(curl -s -o "$work/signup" -w '%{http_code}' --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-H "x-alpha-setup-code: $(./first-sign-up-code.sh .env)" -H 'content-type: application/json' -d "$body" "$BASE/chat/api/auth/sign-up/email")
[ "$code" = 200 ] || fail "sign-up with the demo off answered HTTP $code: $(head -c 300 "$work/signup")"
echo "ok   with the demo off, a member signs up and holds a session"

ALPHA_DEMO=true docker compose up -d --wait --wait-timeout 600 web
demo=$(docker inspect "$(docker compose ps -q web)" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^ALPHA_DEMO=//p')
[ "$demo" = true ] || fail "web was recreated with ALPHA_DEMO=$demo, not true"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)

model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$model" ] || fail "the member sees no model with the demo on"
cid=$(curl -sf --max-time 20 -b "$jar" -c "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
[ -n "$cid" ] || fail "the member could not open a conversation with the demo on"
prompt="Run this Python with your run_code tool and tell me exactly what it printed: print(1 << len('the quick brown fox jumps over the lazy dog'))"
d=$(jq -cn --arg id "$(newid)" --arg p "$prompt" '{inputs:$p, id:$id, is_retry:false}')
curl -sN -o "$work/turn" --max-time 200 -b "$jar" -c "$jar" -H "origin: $BASE" -F "data=$d" "$BASE/conversation/$cid" || true
[ -s "$work/turn" ] || fail "the member's turn with the demo on got no response"
grep -qF '"finalAnswer"' "$work/turn" || fail "the member's turn ended with no final answer: $(head -c 300 "$work/turn")"
echo "ok   with the demo on, the member's run-code turn is answered"

if grep -qE 'sandbox__|"run_code"' "$work/turn"; then fail "the demo's answer stream names a sandbox tool"; fi
echo "ok   the answer stream names no sandbox tool"
docker compose logs --no-color --since "$since" web > "$work/web.log" 2>&1
grep -qF 'the no-data demo runs no code' "$work/web.log" \
	|| fail "web's log has no 'the no-data demo runs no code' for the member's turn, so the sandbox may have been offered"
echo "ok   web refused the sandbox for the member's turn: the no-data demo runs no code"
echo "DEMO NO CODE PASS"
