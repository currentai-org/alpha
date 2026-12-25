#!/usr/bin/env bash
# deploy/compose.yaml as a public, guest-open service, and an abuse probe that checks each attack is refused
# at the layer meant to refuse it. The stack (.github/public-service.compose.yaml) puts an nginx edge in front
# of web, and Otari (Apache-2.0) between web and the model (aimock), with Alpha sending each guest's session
# id as `user` (MODEL_GATEWAY_SENDS_USER=true). Six probes, each printed as `PROBE <name> pass|fail`:
#
#   - id-flood: cookie-less requests, each of which would mint a new guest id, are refused by the edge
#     past its per-address burst, while a guest who already holds a cookie is still served through it;
#   - rate-burst: one guest sending turns back to back is refused by Otari's per-user limit with the
#     composer's own limit copy (never "busy"), the model is not marked busy, and a second guest is
#     still answered;
#   - id-cap: new guests that bypass the edge are refused by Otari's cap on end users once it is full,
#     told new guests are paused, and a guest counted before is still answered;
#   - sweep: with the cap full, one pass of the old-guest sweep (.github/public-service/otari-sweep.py) frees
#     it, and a new guest is answered again;
#   - swept-budget: an end user that spent its budget is swept with the rest and, back again, is still refused,
#     since Otari keeps a deleted end user's counters;
#   - visitor-address: two guests at two addresses behind the edge share one new-guest limit while web has no
#     ADDRESS_HEADER, and web says so once in its log; with the README's two proxy settings each has their own.
#
# The explicit-image screen's fail-closed path is deploy-image-screen's job, beside this one.
#
#   .github/deploy-public-service.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# Never run it on a host whose deploy/ stack is real: it writes deploy/.env and removes the stack's volumes
# at the end. It sends traffic only to the stack it starts.
set -euo pipefail
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
work=$(mktemp -d)
OTARI_ALPHA_KEY="tk-$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"
OTARI_MASTER_KEY="$(openssl rand -hex 32)"
OTARI_PROVIDER_USER_IDENTIFIER_KEY="$(openssl rand -hex 32)"
export OTARI_ALPHA_KEY OTARI_MASTER_KEY OTARI_PROVIDER_USER_IDENTIFIER_KEY
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "OPENAI_BASE_URL=http://otari:8000/api/v1"
	echo "OPENAI_API_KEY=$OTARI_ALPHA_KEY"
	echo "MODEL_GATEWAY_SENDS_USER=true"
	# The edge is the address guests reach, as a TLS proxy would be (deploy/compose.yaml's header).
	echo "PUBLIC_ORIGIN=http://localhost:8080"
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
} > .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml:$root/.github/public-service.compose.yaml"
cleanup() {
	docker rm -f visitor-a visitor-b > /dev/null 2>&1 || true
	docker compose logs --no-color web otari edge > "${DEPLOY_PUBLIC_SERVICE_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "PUBLIC SERVICE FAIL: $*" >&2; exit 1; }
failed=0
verdict() { # NAME pass|fail DETAIL
	echo "PROBE $1 $2 · $3"
	[ "$2" = pass ] || failed=1
}

t0=$SECONDS
docker compose up -d --wait --wait-timeout 900
echo "ok   stack up in $((SECONDS - t0)) s: $(docker compose ps --services | sort | tr '\n' ' ')"
EDGE=http://localhost:8080
WEB=http://localhost:3000
newid() { cat /proc/sys/kernel/random/uuid; }
model=$(curl -sf --max-time 20 "$WEB/api/models" | jq -r '.[0].id // .[0].name // empty')
[ -n "$model" ] || fail "web lists no model through Otari"
echo "ok   web lists $model through Otari"
sends=$(docker inspect "$(docker compose ps -q web)" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^MODEL_GATEWAY_SENDS_USER=//p')
[ "$sends" = true ] || fail "web's environment has MODEL_GATEWAY_SENDS_USER=${sends:-<unset>}, so it names no guest to Otari"

# Every POST carries the public origin, the edge's, whichever address it is sent to.
# conv BASE JAR: a new conversation for the jar's guest (minting one when the jar is empty); prints its id.
conv() {
	{ curl -sf --max-time 20 -c "$2" -b "$2" -H "origin: $EDGE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$1/conversation" || true; } | jq -r '.conversationId // empty'
}
# turn BASE JAR CID: one turn; prints `answered`, or `refused <why>` with the stream's error or HTTP status,
# then `(Send held N s)` when the error carries the wait the page holds Send for.
turn() {
	local d code out="$work/turn.$RANDOM"
	d=$(jq -cn --arg id "$(newid)" '{inputs:"Reply with one short sentence: what is the capital of France?", id:$id, is_retry:false}')
	code=$(curl -sN -o "$out" -w '%{http_code}' --max-time 200 -c "$2" -b "$2" -H "origin: $EDGE" -F "data=$d" "$1/conversation/$3" || true)
	local answer err
	answer=$(jq -rRs '[split("\n")[] | fromjson?] as $e | ($e | map(select(.type=="finalAnswer") | .text) | last) // ($e | map(select(.type=="stream") | .token) | join(""))' < "$out" 2>/dev/null || true)
	err=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="status" and .status=="error") | .message] | first // empty' < "$out" 2>/dev/null || true)
	local hold
	hold=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="status" and .status=="error") | .retryAfterSeconds // empty] | first // empty' < "$out" 2>/dev/null || true)
	if [ "$code" = 200 ] && [ -z "$err" ] && grep -qF "comes from the mock model" <<< "$answer"; then
		echo answered
	else
		echo "refused HTTP $code ${err:-$(head -c 120 "$out" | tr '\n' ' ')}${hold:+ (Send held $hold s)}"
	fi
}
otari429() { docker compose logs --no-color otari 2>/dev/null | grep -cE '" 429|status[=:" ]+429' || true; }

# --- id-flood: 90 cookie-less requests through the edge, then a turn from a guest who holds a cookie.
held="$work/held"
cid=$(conv "$EDGE" "$held")
[ -n "$cid" ] || fail "the first guest could not open a conversation through the edge"
minted=0 limited=0
for _ in $(seq 1 90); do
	c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 -H "origin: $EDGE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$EDGE/conversation" || true)
	case "$c" in 200) minted=$((minted + 1)) ;; 429) limited=$((limited + 1)) ;; esac
done
after=$(turn "$EDGE" "$held" "$cid")
if [ "$limited" -gt 0 ] && [ "$minted" -le 61 ] && [ "$after" = answered ]; then
	verdict id-flood pass "edge minted $minted of 90 cookie-less requests and refused $limited with 429; a cookie holder's turn: $after"
else
	verdict id-flood fail "edge minted $minted of 90 and refused $limited; a cookie holder's turn: $after"
fi

# --- rate-burst: one guest, turns back to back through the edge, until one is refused or 12 are answered.
# Its id is minted at web, as a guest from another address would be: the flood above spent this address's
# mint budget at the edge, and a cookie holder's turns never meet it.
burst="$work/burst"
before429=$(otari429)
bcid=$(conv "$WEB" "$burst")
answered=0 refusal=""
for i in $(seq 1 12); do
	r=$(turn "$EDGE" "$burst" "$bcid")
	if [ "$r" = answered ]; then answered=$((answered + 1)); else refusal="turn $i: $r"; break; fi
done
other="$work/other"
ocid=$(conv "$WEB" "$other")
second=$(turn "$EDGE" "$other" "$ocid")
got429=$(( $(otari429) - before429 ))
# A guest's own limit is theirs, not the model's: the limit copy, and no busy mark for everyone else.
marked_busy=$(docker compose logs --no-color web 2>/dev/null | grep -c 'model marked busy' || true)
if [ -n "$refusal" ] && grep -q 'Too many messages' <<< "$refusal" && grep -qE 'Send held [0-9]+ s' <<< "$refusal" &&
	[ "$marked_busy" = 0 ] &&
	[ "$got429" -gt 0 ] && [ "$second" = answered ]; then
	verdict rate-burst pass "$answered turns answered, then $refusal; Otari answered 429 $got429 time(s); model marked busy 0 times; a second guest: $second"
else
	verdict rate-burst fail "$answered turns answered, refusal: ${refusal:-none in 12}; Otari 429s: $got429; model marked busy $marked_busy time(s); a second guest: $second"
fi

# --- spent: an end user that used up its budget, straight at Otari with the service key on the probe's
# one-request budget. The sweep below deletes it; it must come back still refused, not with a fresh budget.
# otari_call ID: one model call naming ID; prints the HTTP status and Otari's error code.
otari_call() {
	docker compose exec -T otari python - "$1" "$model" <<'PY' 2>&1 || true
import json, os, sys, urllib.error, urllib.request
body = json.dumps({"model": sys.argv[2], "user": sys.argv[1], "messages": [{"role": "user", "content": "hi"}]}).encode()
req = urllib.request.Request("http://localhost:8000/api/v1/chat/completions", data=body, method="POST", headers={
    "Authorization": "Bearer " + os.environ["OTARI_ALPHA_KEY"], "Content-Type": "application/json",
    "Otari-End-User-Budget": "spent-probe"})
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        print(r.status)
except urllib.error.HTTPError as e:
    raw = e.read().decode(errors="replace")
    try:
        d = json.loads(raw)
        nested = [v.get("code") for v in (d.get("detail"), d.get("error")) if isinstance(v, dict)]
        code = d.get("code") or next((c for c in nested if c), None)
    except (ValueError, AttributeError):
        code = None
    print(e.code, code or raw[:120])
PY
}
spent_first=$(otari_call probe-spent)
spent_second=$(otari_call probe-spent)

# --- id-cap: fresh guests straight at web (as if past the edge from many addresses), one turn each.
served=0 capped=0 other_refusal=""
for _ in $(seq 1 40); do
	j="$work/cap.$RANDOM"
	c=$(conv "$WEB" "$j")
	r=$(turn "$WEB" "$j" "$c")
	if [ "$r" = answered ]; then served=$((served + 1)); else capped=$((capped + 1)); other_refusal=$r; fi
done
cap_logged=$(docker compose logs --no-color web otari 2>/dev/null | grep -c 'end_user_limit_reached' || true)
sleep 61 # the per-guest minute from the burst above passes, so the next turn meets only the cap
old=$(turn "$EDGE" "$held" "$cid")
if [ "$capped" -gt 0 ] && [ "$cap_logged" -gt 0 ] && grep -q "isn't taking new guests" <<< "$other_refusal" &&
	[ "$old" = answered ]; then
	verdict id-cap pass "$served of 40 new guests served, $capped refused (last: $other_refusal); end_user_limit_reached logged $cap_logged time(s); a guest counted before: $old"
else
	verdict id-cap fail "$served of 40 new guests served, $capped refused (last: ${other_refusal:-none}); end_user_limit_reached logged $cap_logged time(s); a guest counted before: $old"
fi

# --- sweep: with the cap full, a new guest is refused; one sweep pass with a cutoff after every guest so far
# frees the cap, and the next new guest is answered. PUBLIC_SERVICE_INJURE=sweep-before-guests sets the
# cutoff before any guest existed, so nothing is deleted and this probe must fail.
j="$work/presweep"
pre=$(turn "$WEB" "$j" "$(conv "$WEB" "$j")")
cutoff=$(date -u +%Y-%m-%dT%H:%M:%SZ)
[ "${PUBLIC_SERVICE_INJURE:-none}" != sweep-before-guests ] || cutoff=2000-01-01T00:00:00Z
sleep 1 # a guest minted after the cutoff must not share its second
swept=$(docker compose exec -T otari-sweep python /app/otari-sweep.py --once --before "$cutoff" 2>&1 || true)
j="$work/postsweep"
post=$(turn "$WEB" "$j" "$(conv "$WEB" "$j")")
if [ "$pre" != answered ] && grep -q '^SWEEP deleted [1-9]' <<< "$swept" && [ "$post" = answered ]; then
	verdict sweep pass "a new guest before the sweep: $pre; $swept; a new guest after it: $post"
else
	verdict sweep fail "a new guest before the sweep: $pre; ${swept:-the sweep printed nothing}; a new guest after it: $post"
fi
# The sweep deleted the spent end user too (it was made before the cutoff), and the cap now has room, so
# only its kept counters can refuse it.
spent_after=$(otari_call probe-spent)
if [ "$spent_first" = 200 ] && [ "$spent_second" = "403 budget_exceeded" ] && [ "$spent_after" = "403 budget_exceeded" ]; then
	verdict swept-budget pass "an end user's one-request budget: $spent_first, then $spent_second; after the sweep the same id: $spent_after"
else
	verdict swept-budget fail "an end user's one-request budget: $spent_first, then $spent_second; after the sweep the same id: $spent_after (want 200, 403 budget_exceeded, 403 budget_exceeded)"
fi

# --- visitor-address: two containers on the stack's network are two visitors at two addresses, and the edge
# passes each one's on in X-Forwarded-For. With room for 3 new guests an hour per address, the first visitor
# takes all 3 and the second asks for one. Without ADDRESS_HEADER the second is refused, which shows the probe
# can tell; with deploy/README.md's "Behind a proxy" settings it is served. Recreating web leaves the counts
# in the database, and the two rounds count under different addresses: the edge's, then the visitors' own.
docker compose run -d --no-deps --name visitor-a --entrypoint sleep edge 900 > /dev/null
docker compose run -d --no-deps --name visitor-b --entrypoint sleep edge 900 > /dev/null
# mints VISITOR N: N cookie-less conversations through the edge; prints their HTTP statuses.
mints() {
	for _ in $(seq 1 "$2"); do
		docker exec "$1" curl -s -o /dev/null -w '%{http_code} ' --max-time 20 -H "origin: $EDGE" \
			-H 'content-type: application/json' -d "{\"model\":\"$model\"}" http://edge:8080/conversation || true
	done
}
echo "GUEST_SESSIONS_PER_HOUR_PER_IP=3" >> .env
docker compose up -d --wait --wait-timeout 300 web
shared_a=$(mints visitor-a 4)
shared_b=$(mints visitor-b 1)
warned=$(docker compose logs --no-color web 2>/dev/null | grep -c 'ADDRESS_HEADER is unset' || true)
# The README's lines, read from it, so a change there is what this runs.
sed -n '/^## Behind a proxy$/,/^## /p' README.md | grep -E '^(ADDRESS_HEADER|XFF_DEPTH)=' >> .env
docker compose up -d --wait --wait-timeout 300 web
own_a=$(mints visitor-a 4)
own_b=$(mints visitor-b 1)
docker rm -f visitor-a visitor-b > /dev/null
if [[ "$shared_a" == *429* ]] && [ "$shared_b" = "429 " ] && [ "$warned" = 1 ] &&
	[ "$own_a" = "200 200 200 429 " ] && [ "$own_b" = "200 " ]; then
	verdict visitor-address pass "ADDRESS_HEADER unset: first visitor $shared_a, second $shared_b, $warned warning; with the README's settings: first $own_a, second $own_b"
else
	verdict visitor-address fail "ADDRESS_HEADER unset: first visitor $shared_a, second $shared_b, $warned warning(s); with the README's settings: first $own_a, second $own_b"
fi

[ "$failed" = 0 ] || fail "a probe was not refused where the stack says it is (PROBE lines above)"
echo "PUBLIC SERVICE PASS"
