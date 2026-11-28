#!/usr/bin/env bash
# The upgrade a self-hoster makes: a stack installed from an older release, with people's data in it,
# moved to a newer build by the README's Upgrade commands. Run from the stack's directory (selfhost/ or
# deploy/) by selfhost.yml's upgrade jobs, which do the install and the upgrade themselves:
#
#   UPGRADE_STATE=dir selfhost-upgrade-walk.sh seed    # on the old release, before the upgrade
#   UPGRADE_STATE=dir selfhost-upgrade-walk.sh check   # on the new build, after it
#
# seed: a guest conversation and a signed-in account's conversation, each with one answered turn, read
#   back over HTTP and recorded in UPGRADE_STATE with a copy of .env.
# check: the new build applied every migration in UPGRADE_JOURNAL (the target's
#   web/drizzle/meta/_journal.json) exactly once, 0049_ip_pepper included, and holds one stored pepper;
#   both conversations read back unchanged with the cookies they had; .env is the old one apart from
#   ALPHA_IMAGE, with no CONTRIBUTION_IP_PEPPER, and web logged that it uses the stored pepper, so the
#   per-address caps are on.
#
# UPGRADE_PROFILES is the compose arguments ("--profile local" for selfhost/). Prints one ok/UPGRADE FAIL
# line per check; exits non-zero on any failure. Needs docker compose, curl, jq and sha256sum.
set -euo pipefail

mode=${1:?usage: selfhost-upgrade-walk.sh seed|check}
state=${UPGRADE_STATE:?set UPGRADE_STATE to a directory}
BASE="${UPGRADE_BASE:-http://localhost:${PORT:-3000}}"
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${UPGRADE_PROFILES:-})
mkdir -p "$state"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "UPGRADE FAIL: $*" >&2; exit 1; }
dc() { docker compose "${profiles[@]}" "$@"; }
sql() { dc exec -T db psql -v ON_ERROR_STOP=1 -U alpha -d alpha -Atc "$1"; }

healthy() {
	local code=""
	for _ in $(seq 1 120); do
		code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$BASE/healthcheck" || true)
		[ "$code" = 200 ] && return 0
		sleep 5
	done
	dc ps -a >&2 || true
	dc logs --no-color --tail 80 web >&2 || true
	fail "GET /healthcheck never returned 200 (last: $code)"
}

# The conversation as its owner reads it: its id and every message's author and text. The title is left
# out: it is written by a task that may finish after the turn.
read_back() { # JAR CONVERSATION_ID
	local code
	code=$(curl -s -o "$tmp/conv" -w '%{http_code}' --max-time 20 -b "$1" -H "origin: $BASE" "$BASE/api/v2/conversations/$2")
	[ "$code" = 200 ] || { echo "HTTP $code: $(head -c 300 "$tmp/conv")"; return 1; }
	jq -cS '.json | {id, messages: [.messages[]? | {from, content}]}' < "$tmp/conv"
}

# env_digest: .env without its ALPHA_IMAGE line, which the deploy/ upgrade changes on purpose.
env_digest() { grep -v '^ALPHA_IMAGE=' .env | sha256sum | cut -d' ' -f1; }

turn() { # JAR QUESTION -> conversation id; the turn must end on an answer, not an error
	local jar=$1 model cid data
	model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty') || fail "GET /api/models failed"
	[ -n "$model" ] || fail "no model advertised"
	cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty') || fail "POST /conversation failed"
	[ -n "$cid" ] || fail "POST /conversation returned no conversationId"
	data=$(jq -cn --arg id "$(cat /proc/sys/kernel/random/uuid)" --arg q "$2" '{inputs:$q, id:$id, is_retry:false}')
	curl -sN --max-time "${UPGRADE_TURN_TIMEOUT:-300}" -c "$jar" -b "$jar" -H "origin: $BASE" \
		-F "data=$data" "$BASE/conversation/$cid" > "$tmp/turn" || fail "the turn request failed (curl exit $?)"
	jq -eRs '[split("\n")[] | fromjson? | select(.type == "finalAnswer")] | length > 0' < "$tmp/turn" > /dev/null ||
		{ head -c 1500 "$tmp/turn" >&2; fail "the turn in $cid ended without a final answer"; }
	echo "$cid"
}

auth() { # JAR PATH BODY: Better Auth answers only under its own base path, which the reroute keeps
	local code
	code=$(curl -s -o "$tmp/auth" -w '%{http_code}' --max-time 20 -c "$1" -b "$1" -H "origin: $BASE" \
		-H 'content-type: application/json' -d "$3" "$BASE/chat/api/auth/$2")
	[ "$code" = 200 ] || fail "$2 answered HTTP $code: $(head -c 300 "$tmp/auth")"
}

applied() { sql "select count(*) from drizzle.__drizzle_migrations"; }

if [ "$mode" = seed ]; then
	healthy
	pepper_table=$(sql "select coalesce(to_regclass('public.ip_pepper')::text, 'absent')")
	echo "ok   old release: $(applied) migrations applied, ip_pepper table $pepper_table"
	applied > "$state/migrations.before"

	cid=$(turn "$state/guest.jar" "Reply with one short sentence: what colour is a clear daytime sky?")
	echo "$cid" > "$state/guest.id"
	read_back "$state/guest.jar" "$cid" > "$state/guest.json" || fail "the guest cannot read $cid: $(cat "$state/guest.json")"
	[ "$(jq '.messages | length' "$state/guest.json")" -ge 2 ] || fail "guest conversation $cid holds fewer than two messages"
	echo "ok   guest conversation $cid: $(jq -c '[.messages[].from]' "$state/guest.json")"

	email="upgrade-walk-$(date +%s)@example.org"
	password="upgrade-walk-$(cat /proc/sys/kernel/random/uuid)"
	auth "$state/user.jar" sign-up/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p, name:"Upgrade walk"}')"
	: > "$state/user.jar"
	auth "$state/user.jar" sign-in/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p}')"
	cid=$(turn "$state/user.jar" "Reply with one short sentence: what is two plus two?")
	echo "$cid" > "$state/user.id"
	read_back "$state/user.jar" "$cid" > "$state/user.json" || fail "the account cannot read $cid: $(cat "$state/user.json")"
	[ "$(jq '.messages | length' "$state/user.json")" -ge 2 ] || fail "account conversation $cid holds fewer than two messages"
	owner=$(sql "select u.email from conversations c join \"user\" u on u.id = c.user_id where c.id = '$cid'" 2>/dev/null || true)
	echo "ok   signed-in conversation $cid (owner ${owner:-not read}): $(jq -c '[.messages[].from]' "$state/user.json")"

	grep -q '^CONTRIBUTION_IP_PEPPER=..*' .env && fail ".env already sets CONTRIBUTION_IP_PEPPER; the walk needs an .env from before it"
	env_digest > "$state/env.digest"
	echo "ok   .env recorded, no CONTRIBUTION_IP_PEPPER"
	echo "UPGRADE SEED DONE"
	exit 0
fi

[ "$mode" = check ] || fail "unknown mode $mode"
journal=${UPGRADE_JOURNAL:?set UPGRADE_JOURNAL to the _journal.json of the target build}
healthy
echo "ok   the upgraded stack is healthy: $(dc images web 2>/dev/null | tail -n 1 || true)"

# 1. Every migration once, 0049 among them. drizzle's migrator records each one's journal `when` as
#    created_at, so a count per `when` says how often each ran.
want=$(jq '.entries | length' "$journal")
when=$(jq -r '.entries[] | select(.tag == "0049_ip_pepper") | .when' "$journal")
[ -n "$when" ] || fail "the target journal has no 0049_ip_pepper"
got=$(applied)
echo "note migrations: $(cat "$state/migrations.before") before, $got after, $want in the target journal"
[ "$got" = "$want" ] || fail "$got migrations recorded, the target journal has $want: the upgrade did not migrate"
once=$(sql "select count(*) from drizzle.__drizzle_migrations where created_at = $when")
[ "$once" = 1 ] || fail "0049_ip_pepper is recorded $once times, not once"
dupes=$(sql "select count(*) from (select created_at from drizzle.__drizzle_migrations group by created_at having count(*) > 1) d")
[ "$dupes" = 0 ] || fail "$dupes migrations are recorded more than once"
peppers=$(sql "select count(*) from ip_pepper" 2>&1) || fail "ip_pepper cannot be read: $peppers"
[ "$peppers" = 1 ] || fail "ip_pepper holds $peppers rows, not one"
echo "ok   all $want migrations applied once, 0049_ip_pepper included; ip_pepper holds one pepper"

# 2. Both conversations, as their owners read them before.
for who in guest user; do
	cid=$(cat "$state/$who.id")
	after=$(read_back "$state/$who.jar" "$cid") || fail "the $who cannot read $cid after the upgrade: $after"
	[ "$after" = "$(cat "$state/$who.json")" ] ||
		fail "the $who's conversation $cid changed: before $(cat "$state/$who.json"), after $after"
	echo "ok   $who conversation $cid reads back unchanged with the cookie from before"
done

# 3. The old .env boots, and with no CONTRIBUTION_IP_PEPPER the stored pepper turns the caps on.
[ "$(env_digest)" = "$(cat "$state/env.digest")" ] || fail ".env differs from the one the old release ran on"
grep -q '^CONTRIBUTION_IP_PEPPER=..*' .env && fail ".env gained a CONTRIBUTION_IP_PEPPER"
logs=$(dc logs --no-color --no-log-prefix web 2>&1)
grep -q 'using a pepper stored in the database, so the per-address caps are on' <<<"$logs" ||
	{ grep '\[ip-hash\]\|\[db-migrate\]' <<<"$logs" >&2 || true; fail "web never said it uses the stored pepper, so the caps may be off"; }
if grep -q 'per-identifier caps DISABLED' <<<"$logs"; then fail "web logged that the per-identifier caps are disabled"; fi
echo "ok   the old .env boots unchanged, and web uses the stored pepper: caps on"
echo "UPGRADE PASS"
