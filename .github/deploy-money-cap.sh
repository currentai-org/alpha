#!/usr/bin/env bash
# deploy/compose.yaml with its `money-cap` profile on: Otari between web and the model (aimock), holding a
# spending cap for each person. With the cap at $0.0001 and each turn costing about a third of it
# (.github/money-cap/otari.yml), a guest's turns are refused once their budget is spent, and the probe checks the refusal reaches the guest as Alpha's own words: the
# budget is used up and the UTC time it resets at, never "busy" or a bare error. Prints
# `PROBE money-cap pass|fail · <detail>`.
#
#   .github/deploy-money-cap.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# MONEY_CAP_CASE=too-small sets the cap below one turn's worst case instead: the first turn must be refused
# with copy that blames the cap and never says the person's budget is used up, and web's log must carry the
# operator's `money-cap-no-room` line.
#
# MONEY_CAP_GATEWAY=litellm runs the money-cap-litellm profile instead (.github/money-cap/litellm.yml): the LiteLLM
# proxy serving aimock through two provider adapters. The probe first gets an answer from each provider's
# model, then spends the guest's cap; LiteLLM names no reset time, so the refusal must say the budget is used
# up and name no time.
#
# MONEY_CAP_INJURE=no-user leaves MODEL_GATEWAY_SENDS_USER unset, so Otari sees no person to cap and the probe
# must fail. Never run it on a host whose deploy/ stack is real: it writes deploy/.env and removes the stack's
# volumes at the end.
set -euo pipefail
root=$PWD
cd deploy
[ ! -f .env ] || { echo "deploy/.env exists; refusing to overwrite a real stack's settings" >&2; exit 2; }
work=$(mktemp -d)
gateway=${MONEY_CAP_GATEWAY:-otari}
case "$gateway" in otari) svc=money-cap ;; litellm) svc=money-cap-litellm ;; *) echo "MONEY_CAP_GATEWAY is otari or litellm" >&2; exit 2 ;; esac
# Otari's keys start tk-; LiteLLM takes only keys that start sk-.
prefix=tk; [ "$gateway" = otari ] || prefix=sk
key="$prefix-$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "COMPOSE_PROFILES=$svc"
	echo "OPENAI_API_KEY=$key"
	[ "${MONEY_CAP_INJURE:-none}" = no-user ] || echo "MODEL_GATEWAY_SENDS_USER=true"
	echo "MONEY_CAP_ALPHA_KEY=$key"
	if [ "${MONEY_CAP_CASE:-spent}" = too-small ]; then echo "MONEY_CAP_USD=0.00001"; else echo "MONEY_CAP_USD=0.0001"; fi
	if [ "$gateway" = litellm ]; then
		echo "OPENAI_BASE_URL=http://money-cap-litellm:4000/v1"
		echo "MONEY_CAP_LITELLM_PERIOD=1d"
		echo "LITELLM_MASTER_KEY=sk-$(openssl rand -hex 32)"
	else
		echo "OPENAI_BASE_URL=http://money-cap:8000/api/v1"
		echo "MONEY_CAP_RESET=calendar_day"
		echo "OTARI_MASTER_KEY=$(openssl rand -hex 32)"
		echo "OTARI_PROVIDER_USER_IDENTIFIER_KEY=$(openssl rand -hex 32)"
	fi
	echo "FILES_ACCESS_KEY=$(openssl rand -hex 16)"
	echo "FILES_SECRET_KEY=$(openssl rand -hex 32)"
} > .env
export COMPOSE_FILE="compose.yaml:$root/.github/deploy-aimock.compose.yaml:$root/.github/$svc.compose.yaml"
cleanup() {
	docker compose logs --no-color web "$svc" > "${DEPLOY_MONEY_CAP_LOG:-/dev/null}" 2>&1 || true
	docker compose down -v > /dev/null 2>&1 || true
	rm -f .env
	rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "MONEY CAP FAIL: $*" >&2; exit 1; }

t0=$SECONDS
docker compose up -d --wait --wait-timeout 900
echo "ok   stack up in $((SECONDS - t0)) s: $(docker compose ps --services | sort | tr '\n' ' ')"
WEB=http://localhost:3000
models=$(curl -sf --max-time 20 "$WEB/api/models" | jq -r '.[] | .id // .name')
model=$(head -n1 <<< "$models")
[ -n "$model" ] || fail "web lists no model through $gateway"
echo "ok   web lists $(tr '\n' ' ' <<< "$models")through $gateway"

newid() { cat /proc/sys/kernel/random/uuid; }
# conv JAR [MODEL]: a new conversation on MODEL (the first listed when unset) for the jar's guest (minting one when the jar is empty); prints its id.
conv() {
	{ curl -sf --max-time 20 -c "$1" -b "$1" -H "origin: $WEB" -H 'content-type: application/json' \
		-d "{\"model\":\"${2:-$model}\"}" "$WEB/conversation" || true; } | jq -r '.conversationId // empty'
}
# turn JAR CID: one turn; prints `answered`, or `refused <the stream's error, or the HTTP status>`.
turn() {
	local d code out="$work/turn.$RANDOM" answer err
	d=$(jq -cn --arg id "$(newid)" '{inputs:"Reply with one short sentence: what is the capital of France?", id:$id, is_retry:false}')
	code=$(curl -sN -o "$out" -w '%{http_code}' --max-time 200 -c "$1" -b "$1" -H "origin: $WEB" -F "data=$d" "$WEB/conversation/$2" || true)
	answer=$(jq -rRs '[split("\n")[] | fromjson?] as $e | ($e | map(select(.type=="finalAnswer") | .text) | last) // ($e | map(select(.type=="stream") | .token) | join(""))' < "$out" 2>/dev/null || true)
	err=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="status" and .status=="error") | .message] | first // empty' < "$out" 2>/dev/null || true)
	if [ "$code" = 200 ] && [ -z "$err" ] && grep -qF "comes from the mock model" <<< "$answer"; then
		echo answered
	else
		echo "refused HTTP $code ${err:-$(head -c 160 "$out" | tr '\n' ' ')}"
	fi
}

jar="$work/guest"
# --- two providers (LiteLLM only): the guest gets an answer from each model, each behind its own adapter.
if [ "$gateway" = litellm ]; then
	[ "$(wc -l <<< "$models")" -ge 2 ] || fail "web lists $(wc -l <<< "$models") model(s); the two-provider stack serves two"
	while read -r m; do
		c=$(conv "$jar" "$m")
		[ -n "$c" ] || fail "the guest could not open a conversation on $m"
		r=$(turn "$jar" "$c")
		[ "$r" = answered ] || fail "$m did not answer through LiteLLM: $r"
		echo "ok   $m answered through LiteLLM"
	done <<< "$models"
fi

# --- money-cap: one guest's turns until one is refused, at most ten.
cid=$(conv "$jar")
[ -n "$cid" ] || fail "the guest could not open a conversation"
answered=0 refusal=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
	r=$(turn "$jar" "$cid")
	if [ "$r" = answered ]; then answered=$((answered + 1)); else refusal=$r; break; fi
done
spent=$(docker compose logs --no-color "$svc" 2>/dev/null | grep -c 'budget_exceeded' || true)
if [ "${MONEY_CAP_CASE:-spent}" = too-small ]; then
	logged=$(docker compose logs --no-color web 2>/dev/null | grep -c 'money-cap-no-room' || true)
	if [ "$answered" = 0 ] && grep -q 'has no room for this request' <<< "$refusal" \
		&& ! grep -qiE 'used up|busy' <<< "$refusal" && [ "$logged" -gt 0 ]; then
		echo "PROBE money-cap too-small pass · first turn refused: $refusal; operator log lines: $logged"
		echo "MONEY CAP PASS"
		exit 0
	fi
	echo "PROBE money-cap too-small fail · $answered turn(s) answered, then: ${refusal:-no refusal}; operator log lines: $logged"
	exit 1
fi
if [ "$gateway" = litellm ]; then
	expect='Budget used up: this service caps what each person can spend, and yours is spent until the cap resets'
else
	expect='Budget used up: .* resets at [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} UTC'
fi
if grep -qE "$expect" <<< "$refusal" && ! grep -qi busy <<< "$refusal"; then
	echo "PROBE money-cap $gateway pass · $answered turn(s) answered under a \$0.0001 cap, then: $refusal"
else
	echo "PROBE money-cap $gateway fail · $answered turn(s) answered, then: ${refusal:-no refusal in 10 turns}; budget_exceeded in $svc's log: $spent"
	exit 1
fi
# The workspace page's spend line reads Otari's end-user API with web's own key (web/src/lib/chat/server/
# gatewaySpend.ts). LiteLLM serves a person's spend only to an admin key, which web does not hold, so on
# LiteLLM the workspace page shows no spend line and there is nothing to read.
if [ "$gateway" = litellm ]; then
	echo "PROBE money-cap spend-read skip · LiteLLM serves per-person spend only to an admin key; the spend line is Otari's"
	echo "MONEY CAP PASS"
	exit 0
fi
# From inside web, with web's env, that read must return the guest with a spend above 0.
read_spend='fetch(process.env.OPENAI_BASE_URL.replace(/\/+$/, "") + "/end-users?limit=1000", { headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY } }).then(async (r) => { const rows = r.ok ? await r.json() : []; const top = rows.reduce((m, u) => Math.max(m, Number(u.spend) || 0), 0); console.log(r.status + " " + rows.length + " " + top); })'
seen=$(docker compose exec -T web node -e "$read_spend" 2>&1 || true)
read -r status people top <<< "$seen"
if [ "$status" = 200 ] && [ "${people:-0}" -ge 1 ] && awk "BEGIN { exit !(${top:-0} > 0) }"; then
	echo "PROBE money-cap spend-read pass · web's key reads $people end user(s) from Otari, the most spent \$$top"
else
	echo "PROBE money-cap spend-read fail · web's key read: ${seen:-nothing}"
	exit 1
fi
echo "MONEY CAP PASS"
