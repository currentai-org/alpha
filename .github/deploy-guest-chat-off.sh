#!/usr/bin/env bash
# Guest chat is off by default on deploy/compose.yaml, for a members-only group:
#
#   - with no AUTOMATIC_LOGIN in .env, deploy/compose.yaml alone gives web AUTOMATIC_LOGIN=true;
#   - a cookie-less page load and a cookie-less turn are both sent to sign-in, and neither response sets
#     the session cookie (hf-chat), so no guest session is started;
#   - a person who signs up and signs in still opens a conversation and gets an answer;
#   - update.sh's version check, which has no session, still reads the version;
#   - sharing a chat by link is on with nothing set: a member makes a link that expires in 30 days, another
#     reader is sent to sign-in and back, and once the 30 days are up the link answers 404.
#
#   .github/deploy-guest-chat-off.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# Run it only on a throwaway host: it writes deploy/.env, and at the end it removes the stack and its volumes.
set -euo pipefail
# The selfhost workflow turns guest chat on for its other jobs; this one boots the shipped default.
unset AUTOMATIC_LOGIN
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
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml"
cleanup() {
	docker compose logs --no-color web > "${DEPLOY_GUEST_CHAT_OFF_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "GUEST CHAT OFF FAIL: $*" >&2; exit 1; }

shipped=$(docker compose -f compose.yaml config --format json | jq -r '.services.web.environment.AUTOMATIC_LOGIN')
[ "$shipped" = true ] || fail "deploy/compose.yaml gives web AUTOMATIC_LOGIN=$shipped with no setting in .env, not true"
echo "ok   shipped default: AUTOMATIC_LOGIN=true with no setting in .env"
# The CI overlay turns guest chat on for the other smokes, so this stack sets the shipped value back.
echo "AUTOMATIC_LOGIN=true" >> .env
docker compose up -d --wait --wait-timeout 600
BASE=http://localhost:3000
newid() { cat /proc/sys/kernel/random/uuid; }

# refused NAME METHOD PATH: a cookie-less request must be sent to sign-in and set no session cookie.
refused() {
	local code
	if [ "$2" = POST ]; then
		code=$(curl -s -o /dev/null -D "$work/$1.h" -w '%{http_code}' --max-time 20 -X POST -H "origin: $BASE" \
			-H 'content-type: application/json' -d '{}' "$BASE$3")
	else
		code=$(curl -s -o /dev/null -D "$work/$1.h" -w '%{http_code}' --max-time 20 -H 'accept: text/html' "$BASE$3")
	fi
	case "$code" in
		301 | 302 | 303 | 307 | 308) grep -qi '^location:.*login' "$work/$1.h" || fail "$1: $2 $3 answered $code without sending the visitor to sign-in" ;;
		401) ;;
		*) fail "$1: $2 $3 answered HTTP $code, not a refusal" ;;
	esac
	if grep -qi '^set-cookie: *hf-chat=' "$work/$1.h"; then fail "$1: $2 $3 set a guest session cookie"; fi
	echo "ok   $1: $2 $3 is refused with $code and sets no session cookie"
}
refused page GET /
refused warm GET /api/warm
refused turn POST /conversation

# A member still chats: the first account signs up with a password and opens a conversation.
jar="$work/jar"
email="guest-chat-off-$(date +%s)@example.org"
body=$(jq -cn --arg e "$email" --arg p "member-$(newid)" '{email:$e, password:$p, name:"Member"}')
code=$(curl -s -o "$work/signup" -w '%{http_code}' --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" \
	-H "x-alpha-setup-code: $(./first-sign-up-code.sh .env)" -H 'content-type: application/json' -d "$body" "$BASE/chat/api/auth/sign-up/email")
[ "$code" = 200 ] || fail "sign-up answered HTTP $code: $(head -c 300 "$work/signup")"
model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$model" ] || fail "a signed-in member sees no model"
cid=$(curl -sf --max-time 20 -b "$jar" -c "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
[ -n "$cid" ] || fail "a signed-in member could not open a conversation"
d=$(jq -cn --arg id "$(newid)" '{inputs:"Reply with one short sentence: what is the capital of France?", id:$id, is_retry:false}')
curl -sN -o "$work/turn" --max-time 200 -b "$jar" -c "$jar" -H "origin: $BASE" -F "data=$d" "$BASE/conversation/$cid" || true
grep -qF "comes from the mock model" "$work/turn" || fail "a signed-in member's turn got no answer: $(head -c 300 "$work/turn")"
echo "ok   a signed-in member opens a conversation and is answered"

# share-links is on in a self-host with no setting, so the member shares that chat.
share=$(curl -sf --max-time 20 -b "$jar" -c "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d '{}' "$BASE/api/v2/conversations/$cid/share") || fail "sharing a chat was refused on a stack with no share setting"
sid=$(jq -r '.share.id // empty' <<< "$share")
[ -n "$sid" ] || fail "sharing a chat made no link: $share"
days=$(jq -r '.share | ((.expiresAt | sub("\\.[0-9]+Z$"; "Z") | fromdate) - (.updatedAt | sub("\\.[0-9]+Z$"; "Z") | fromdate)) / 86400' <<< "$share")
[ "$days" = 30 ] || fail "a new share link expires after $days days, not 30"
opens() { curl -s -o "$work/shared" -w '%{http_code}' --max-time 20 -b "$jar" -H 'accept: text/html' "$BASE/r/$sid"; }
code=$(opens)
[ "$code" = 200 ] || fail "a member opening a fresh share link got HTTP $code"
grep -qF "comes from the mock model" "$work/shared" || fail "the share link's page does not show the chat"
refused shared GET "/r/$sid"
grep -qi "^location:.*login?next=.*$sid" "$work/shared.h" || fail "a signed-out reader is sent to sign-in with no way back to the shared chat"
echo "ok   sharing is on with nothing set, and a member opens the link"
# Age the link past its lifetime in the database, the only clock this stack can move.
aged=$(docker compose exec -T db psql -U alpha -d alpha -tAc \
	"update shared_conversations set updated_at = updated_at - interval '30 days' where id = '$sid' returning 'aged'" | head -1)
[ "$aged" = aged ] || fail "could not age the share link in the database"
code=$(opens)
[ "$code" = 404 ] || fail "a share link past its 30 days answered HTTP $code, not 404"
echo "ok   a share link past its 30 days answers 404"

# update.sh learns what it is moving from with no session, once an account exists: the same request it makes.
served=$(curl -fsS --max-time 10 "$BASE/chat/api/version" 2> /dev/null | jq -r '.version // empty' 2> /dev/null || true)
[ -n "$served" ] || fail "update.sh's version check got no version without a session: $(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 10 "$BASE/chat/api/version")"
echo "ok   update.sh's version check reads $served without a session"
echo "GUEST CHAT OFF PASS"
