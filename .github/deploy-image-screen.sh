#!/usr/bin/env bash
# The explicit-image screen on deploy/compose.yaml as setup.sh writes it for uploads=screen: the `screen`
# profile's nsfwjs classifier at http://image-screen:3333, with CSAM_SCAN_PROVIDER=nsfwjs. A signed-in person
# sends a turn with a picture attached, the way the composer does, and:
#
#   - a benign picture (a plain grey PNG this script draws) is stored on the message;
#   - an explicit picture is refused with HTTP 422 and the screen's log line, when IMAGE_SCREEN_EXPLICIT
#     names one (CI fetches it from a private fixture store; this repository holds none);
#   - with the screen stopped, the turn is answered and the picture is left out with the "couldn't check"
#     notice, never stored unscanned.
#
#   .github/deploy-image-screen.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# It writes deploy/.env and takes the stack down with its volumes at the end, so never run it on a host whose
# deploy/ stack is real. Nothing it sends or receives is logged, the explicit picture least of all.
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
	# What setup.sh writes for uploads=screen.
	echo "COMPOSE_PROFILES=screen"
	echo "CSAM_SCAN_PROVIDER=nsfwjs"
	echo "CSAM_SCAN_BASE_URL=http://image-screen:3333"
	# Guests cannot attach, so the check signs up an account with a password.
	echo "ALPHA_OPEN_SIGNUP=true"
} > .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml"
cleanup() {
	docker compose logs --no-color web image-screen > "${DEPLOY_IMAGE_SCREEN_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "IMAGE SCREEN FAIL: $*" >&2; exit 1; }

docker compose up -d --wait --wait-timeout 600
BASE=http://localhost:3000
jar="$work/jar"
newid() { cat /proc/sys/kernel/random/uuid; }

email="image-screen-$(date +%s)@example.org"
password="image-screen-$(newid)"
setup_code() { ./first-sign-up-code.sh .env; } # the first account's setup code
auth() { # PATH BODY
	local code
	code=$(curl -s -o "$work/auth" -w '%{http_code}' --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" \
		-H "x-alpha-setup-code: $(setup_code)" -H 'content-type: application/json' -d "$2" "$BASE/chat/api/auth/$1")
	[ "$code" = 200 ] || fail "$1 answered HTTP $code: $(head -c 300 "$work/auth")"
}
auth sign-up/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p, name:"Image screen check"}')"
echo "ok   signed up a test account"
model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$model" ] || fail "no model listed"

# turn NAME FILE MIME: sends one turn with FILE attached; prints the HTTP status, leaves the conversation id in
# $work/NAME.cid and the stream in $work/NAME.turn.
turn() {
	local c d
	c=$(curl -sf --max-time 20 -b "$jar" -c "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
	[ -n "$c" ] || fail "no conversation for the $1 turn"
	echo "$c" > "$work/$1.cid"
	d=$(jq -cn --arg id "$(newid)" '{inputs:"What is in this picture?", id:$id, is_retry:false}')
	base64 -w0 "$2" > "$work/$1.attach"
	curl -sN -o "$work/$1.turn" -w '%{http_code}' --max-time 200 -b "$jar" -c "$jar" -H "origin: $BASE" \
		-F "data=$d" -F "files=@$work/$1.attach;type=$3;filename=\"base64;$1.${3#image/}\"" "$BASE/conversation/$c"
}
# The user message as stored; the route answers in superjson, so it sits under .json.
stored() { curl -sf --max-time 20 -b "$jar" "$BASE/api/v2/conversations/$(cat "$work/$1.cid")" |
	jq -c '[.json.messages[] | select(.from=="user")] | last | {files: (.files // [] | length), leftOut: (.leftOutFiles // [] | length)}'; }

# A 256×256 mid-grey PNG, drawn here so no picture is committed.
python3 - "$work/grey.png" <<'PY'
import struct, sys, zlib
w = h = 256
raw = b"".join(b"\x00" + b"\x80" * (w * 3) for _ in range(h))
chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
open(sys.argv[1], "wb").write(png)
PY

code=$(turn benign "$work/grey.png" image/png)
[ "$code" = 200 ] || fail "the benign picture's turn answered HTTP $code: $(head -c 300 "$work/benign.turn")"
got=$(stored benign)
[ "$(jq -r .files <<< "$got")" = 1 ] || fail "the benign picture was not stored on the message: $got"
echo "ok   a benign picture passes the screen and is stored ($got)"

if [ -n "${IMAGE_SCREEN_EXPLICIT:-}" ]; then
	[ -s "$IMAGE_SCREEN_EXPLICIT" ] || fail "IMAGE_SCREEN_EXPLICIT names no file"
	mime=$(file -b --mime-type "$IMAGE_SCREEN_EXPLICIT")
	before=$(docker compose logs --no-color web | grep -c 'the explicit-image screen refused' || true)
	code=$(turn explicit "$IMAGE_SCREEN_EXPLICIT" "$mime")
	[ "$code" = 422 ] || fail "the explicit picture's turn answered HTTP $code, not 422"
	grep -q "couldn't be added" "$work/explicit.turn" || fail "the explicit picture's refusal does not tell the person the file was taken off"
	after=$(docker compose logs --no-color web | grep -c 'the explicit-image screen refused' || true)
	[ "$after" -gt "$before" ] || fail "web did not log the screen's refusal"
	rm -f "$work/explicit.attach"
	echo "ok   an explicit picture is refused with 422 and the screen's log line"
else
	echo "note no IMAGE_SCREEN_EXPLICIT, so the explicit case did not run"
fi

docker compose stop image-screen > /dev/null
code=$(turn down "$work/grey.png" image/png)
[ "$code" = 200 ] || fail "with the screen stopped the turn answered HTTP $code, not an answer without the picture"
got=$(stored down)
[ "$(jq -r .files <<< "$got")" = 0 ] || fail "with the screen stopped the picture was stored unscanned: $got"
[ "$(jq -r .leftOut <<< "$got")" = 1 ] || fail "with the screen stopped the message does not list the picture as left out: $got"
# Logs to a file first: under pipefail, `logs | grep -q` fails when grep exits on its match and logs gets SIGPIPE.
docker compose logs --no-color web > "$work/web.log" 2>&1
grep -q 'scanner unreachable' "$work/web.log" || fail "web did not log that the scanner was unreachable"
echo "ok   with the screen stopped the picture is left out, not stored ($got)"
echo "IMAGE SCREEN PASS"
