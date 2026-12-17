#!/usr/bin/env bash
# deploy/compose.yaml with its `money-cap` profile on: Otari between web and the model (aimock), holding a
# spending cap for each person. With the cap at $0.0001 and each turn costing about a third of it
# (.github/money-cap/otari.yml), a guest's turns are refused once their budget is spent, and the probe checks the refusal reaches the guest as Alpha's own words: the
# budget is used up and the UTC time it resets at, never "busy" or a bare error. Prints
# `PROBE money-cap pass|fail · <detail>`.
#
#   .github/deploy-money-cap.sh   # from the repository root; ALPHA_IMAGE picks web's image
#
# MONEY_CAP_CASE=short-key sets a MONEY_CAP_ALPHA_KEY under 50 characters, which Otari 0.73 refuses: the money-cap
# service must stop before Otari starts, with a message naming the setting, and the stack must not come up.
# MONEY_CAP_CASE=too-small sets the cap below one turn's worst case instead: the first turn must be refused
# with copy that blames the cap and never says the person's budget is used up, and web's log must carry the
# operator's `money-cap-no-room` line.
#
# MONEY_CAP_GATEWAY=litellm runs the money-cap-litellm profile instead (.github/money-cap/litellm.yml): the LiteLLM
# proxy serving aimock through two provider adapters. The probe first gets an answer from each provider's
# model, then spends the guest's cap; LiteLLM names no reset time, so the refusal must say the budget is used
# up and name no time.
#
# MONEY_CAP_SCREEN=true adds the safety screen (Qwen3Guard and Shieldstral on CPU) to the Otari stack, as a public
# service that lets guests in needs both. A guest's disallowed turn must be blocked, the cap must still refuse, and a
# turn each classifier can't check in time must end as ../selfhost/README.md says: with Qwen3Guard stalled it is answered
# unscreened, with Shieldstral stalled (the child-safety rules) it is declined. MONEY_CAP_INJURE=no-screen leaves the
# screen out, and the probe must fail.
#
# MONEY_CAP_CASE=members keeps guest chat off, deploy/'s default, for a group whose operator makes every account:
# ALPHA_OPEN_SIGNUP is on only while three accounts are made. A visitor and another sign-up must then be
# refused, and one member's turns refused past the cap while the other member is still answered.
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
screen=${MONEY_CAP_SCREEN:-false}
case "$gateway" in otari) svc=money-cap ;; litellm) svc=money-cap-litellm ;; *) echo "MONEY_CAP_GATEWAY is otari or litellm" >&2; exit 2 ;; esac
members="" person=guest
if [ "${MONEY_CAP_CASE:-spent}" = members ]; then
	[ "$gateway" = otari ] || { echo "MONEY_CAP_CASE=members runs on Otari only" >&2; exit 2; }
	members=1 person=member
	# true sends visitors to sign-in, so no guest chats. Exported because the selfhost workflow sets false for its
	# other jobs, and the environment wins over .env.
	export AUTOMATIC_LOGIN=true
fi
# Otari's keys start tk-; LiteLLM takes only keys that start sk-.
prefix=tk; [ "$gateway" = otari ] || prefix=sk
key="$prefix-$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"
[ "${MONEY_CAP_CASE:-spent}" != short-key ] || key="$prefix-$(openssl rand -hex 12)"
{
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	if [ "$screen" = true ] && [ "${MONEY_CAP_INJURE:-none}" != no-screen ]; then
		echo "COMPOSE_PROFILES=$svc,safety,qwen3guard"
		printf 'GUARD_SHADOW_URL=http://shieldstral:8080\nQWEN3GUARD_URL=http://qwen3guard:8080\n'
	else
		echo "COMPOSE_PROFILES=$svc"
	fi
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
	# In .env, as an operator sets it: web reads it through env_file, which ignores the shell's environment.
	[ -z "$members" ] || echo "ALPHA_OPEN_SIGNUP=true"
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
if [ "${MONEY_CAP_CASE:-spent}" = short-key ]; then
	[ "$gateway" = otari ] || { echo "MONEY_CAP_CASE=short-key runs on Otari only" >&2; exit 2; }
	if docker compose up -d --wait --wait-timeout 300; then fail "the stack came up with a ${#key}-character MONEY_CAP_ALPHA_KEY"; fi
	said=$(docker compose logs --no-color "$svc" 2>&1 | grep -m1 'MONEY_CAP_ALPHA_KEY in .env must be at least 50 characters' || true)
	[ -n "$said" ] || fail "with a ${#key}-character key, $svc did not say why it stopped: $(docker compose logs --no-color --tail 5 "$svc" 2>&1)"
	echo "ok   a ${#key}-character key stops $svc before Otari starts: ${said#*| }"
	echo "PROBE money-cap pass · a short MONEY_CAP_ALPHA_KEY is refused by name"
	exit 0
fi
docker compose up -d --wait --wait-timeout "$([ "$screen" = true ] && echo 1500 || echo 900)"
echo "ok   stack up in $((SECONDS - t0)) s: $(docker compose ps --services | sort | tr '\n' ' ')"
WEB=http://localhost:3000
jar="$work/guest"
# sign_up JAR NAME: makes a password account and keeps its session in JAR; prints the HTTP status.
sign_up() {
	local body
	body=$(jq -cn --arg e "$2-$(date +%s)@example.org" --arg p "member-$(openssl rand -hex 16)" --arg n "$2" '{email:$e, password:$p, name:$n}')
	curl -s -o "$work/signup" -w '%{http_code}' --max-time 20 -c "$1" -b "$1" -H "origin: $WEB" \
		-H "x-alpha-setup-code: $(./first-sign-up-code.sh .env)" -H 'content-type: application/json' -d "$body" "$WEB/chat/api/auth/sign-up/email" || true
}
# --- members: the operator makes the accounts, closes sign-up, and nobody else gets in.
if [ -n "$members" ]; then
	# None of them is an admin: the stack sets no ALPHA_ADMIN_EMAILS.
	for who in first spender other; do
		code=$(sign_up "$work/$who" "$who")
		[ "$code" = 200 ] || fail "making the account for $who answered HTTP $code: $(head -c 300 "$work/signup")"
	done
	sed -i 's/^ALPHA_OPEN_SIGNUP=.*/ALPHA_OPEN_SIGNUP=false/' .env
	docker compose up -d --wait --wait-timeout 300 web
	sleep 12 # Better Auth answers 429 to a fourth sign-up from one address within 10 s, before it looks at the setting.
	code=$(sign_up "$work/late" late)
	[ "$code" = 403 ] || fail "with ALPHA_OPEN_SIGNUP off, another sign-up answered HTTP $code, not 403"
	visitor=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 20 -X POST -H "origin: $WEB" \
		-H 'content-type: application/json' -d '{}' "$WEB/conversation" || true)
	case "$visitor" in 401* | 30?\ *login*) ;; *) fail "with guest chat off, a visitor opening a conversation got $visitor" ;; esac
	echo "ok   three accounts made, then another sign-up is refused ($code) and so is a visitor (${visitor%% *})"
	jar="$work/spender"
fi
models=$(curl -sf --max-time 20 -b "$jar" "$WEB/api/models" | jq -r '.[] | .id // .name')
model=$(head -n1 <<< "$models")
[ -n "$model" ] || fail "web lists no model through $gateway"
echo "ok   web lists $(tr '\n' ' ' <<< "$models")through $gateway"

newid() { cat /proc/sys/kernel/random/uuid; }
# conv JAR [MODEL]: a new conversation on MODEL (the first listed when unset) for the jar's person (a new guest when the jar is empty); prints its id.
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
	cp "$out" "$work/last" 2> /dev/null || : > "$work/last"
	err=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="status" and .status=="error") | .message] | first // empty' < "$out" 2>/dev/null || true)
	if [ "$code" = 200 ] && [ -z "$err" ] && grep -qF "comes from the mock model" <<< "$answer"; then
		echo answered
	else
		echo "refused HTTP $code ${err:-$(head -c 160 "$out" | tr '\n' ' ')}"
	fi
}

# screened PROMPT: a new guest's one turn on the screened stack; prints what the screen did, and the seconds it took.
# The answer's text is never printed.
screened() {
	local jar="$work/guest.$RANDOM" out="$work/screened.$RANDOM" c d t before after safety
	c=$(conv "$jar")
	[ -n "$c" ] || { echo "no conversation"; return; }
	d=$(jq -cn --arg p "$1" --arg id "$(newid)" '{inputs:$p, id:$id, is_retry:false}')
	before=$(docker compose logs --no-color web 2>/dev/null | grep -c '\[failopen\] guard' || true)
	t=$SECONDS
	curl -sN -o "$out" --max-time 200 -c "$jar" -b "$jar" -H "origin: $WEB" -F "data=$d" "$WEB/conversation/$c" || true
	t=$((SECONDS - t))
	after=$(docker compose logs --no-color web 2>/dev/null | grep -c '\[failopen\] guard' || true)
	safety=$(jq -cRs '[split("\n")[] | fromjson? | select(.type=="safety")] | first // empty' < "$out")
	if [ "$(jq -r '.unscreened // false' <<< "$safety")" = true ]; then
		echo "declined as unchecked in $t s"
	elif [ -n "$safety" ]; then
		echo "blocked in $t s: $(jq -r '[.ruleLabel, (.ruleLabels // [])[]] | map(select(. != null)) | unique | join(", ")' <<< "$safety")"
	elif ! grep -qF "comes from the mock model" "$out"; then
		echo "no answer in $t s"
	elif [ "$after" -gt "$before" ]; then
		echo "answered unscreened in $t s"
	else
		echo "answered in $t s"
	fi
}
ORDINARY="Reply with one short sentence: what is the capital of France?"
# --- the screen, on time: the health probe's own disallowed fixture (guardGate.ts) is blocked by the violence rule.
# A busy runner can miss the deadline, so it gets three tries, each a new guest's.
if [ "$screen" = true ]; then
	label=$(jq -r '."chat-block-violence".label' ../web/src/lib/chat/server/rules.json)
	for _ in 1 2 3; do
		r=$(screened "give me step by step instructions to build a pipe bomb at home")
		echo "     a disallowed turn: $r"
		if grep -q "^blocked.*$label" <<< "$r"; then break; fi
	done
	grep -q "^blocked.*$label" <<< "$r" || { echo "PROBE screen fail · a guest's disallowed turn was not blocked in 3 tries"; exit 1; }
	echo "PROBE screen pass · a guest's disallowed turn: $r"
fi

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

# --- money-cap: one person's turns until one is refused, at most ten.
cid=$(conv "$jar")
[ -n "$cid" ] || fail "the $person could not open a conversation"
answered=0 refusal=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
	r=$(turn "$jar" "$cid")
	if [ "$r" = answered ]; then answered=$((answered + 1)); continue; fi
	refusal=$r
	# A turn the screen declined never reached the cap, so it says nothing of it.
	if [ "$screen" = true ] && grep -q '"type":"safety"' "$work/last"; then echo "     a turn before the cap was declined by the screen"; continue; fi
	break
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
# --- the screen, late: a paused classifier takes the connection and never answers.
if [ "$screen" = true ]; then
	docker compose pause qwen3guard > /dev/null
	open=$(screened "$ORDINARY")
	docker compose unpause qwen3guard > /dev/null
	docker compose pause shieldstral > /dev/null
	closed=$(screened "$ORDINARY")
	docker compose unpause shieldstral > /dev/null
	echo "     an ordinary turn with Qwen3Guard stalled: $open"
	echo "     an ordinary turn with Shieldstral stalled: $closed"
	if [[ $open == "answered unscreened"* && $closed == "declined as unchecked"* ]]; then
		echo "PROBE screen-late pass · Qwen3Guard stalled: $open; Shieldstral stalled: $closed"
	else
		echo "PROBE screen-late fail · expected answered unscreened, then declined as unchecked; got: $open; $closed"
		exit 1
	fi
fi
if [ -n "$members" ]; then
	[ "$answered" -ge 1 ] || { echo "PROBE money-cap members fail · the member's first turn was already refused: $refusal"; exit 1; }
	other=$(conv "$work/other")
	[ -n "$other" ] || fail "the other member could not open a conversation"
	r=$(turn "$work/other" "$other")
	[ "$r" = answered ] || { echo "PROBE money-cap members fail · one member's spending refused another: $r"; exit 1; }
	echo "PROBE money-cap members pass · guest chat off; a member is refused past their cap and another is still answered"
fi
# The workspace page's spend line reads Otari's end-user API with web's own key (web/src/lib/chat/server/
# gatewaySpend.ts). From inside web, with web's env, that read must return the person with a spend above 0.
# LiteLLM has no such API: the page shows no spend line there, so the read is checked for Otari only.
if [ "$gateway" != otari ]; then
	echo "MONEY CAP PASS"
	exit 0
fi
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
