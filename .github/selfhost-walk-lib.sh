# shellcheck shell=bash disable=SC2154 # profiles, tmp, BASE and fail come from the script that sources this
# Shared by the self-host data walks (.github/selfhost-upgrade-walk.sh, .github/selfhost-backup-walk.sh):
# put a guest's and an account's conversation in a running stack, read them back as their owners, and
# talk to its database. Sourced, never run. Expects `fail` defined, `tmp` set to a scratch directory and
# BASE, `profiles` (compose arguments) set by the caller.

dc() { docker compose "${profiles[@]}" "$@"; }
# WALK_PSQL_CONTAINER names a container running the stack's database outside compose (a moved install,
# selfhost.yml's move-db-selfhost job), reached as WALK_PSQL_USER on WALK_PSQL_DB.
sql() {
	if [ -n "${WALK_PSQL_CONTAINER:-}" ]; then
		docker exec -i "$WALK_PSQL_CONTAINER" psql -v ON_ERROR_STOP=1 -U "${WALK_PSQL_USER:-alpha}" \
			-d "${WALK_PSQL_DB:-alpha}" -Atc "$1"
	else
		dc exec -T db psql -v ON_ERROR_STOP=1 -U alpha -d alpha -Atc "$1"
	fi
}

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

turn() { # JAR QUESTION -> conversation id; the turn must end on an answer, not an error
	local jar=$1 model cid data
	# With the jar: a stack with guest chat off lists models only to a signed-in member.
	model=$(curl -sf --max-time 20 -b "$jar" "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty') || fail "GET /api/models failed"
	[ -n "$model" ] || fail "no model advertised"
	cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty') || fail "POST /conversation failed"
	[ -n "$cid" ] || fail "POST /conversation returned no conversationId"
	data=$(jq -cn --arg id "$(cat /proc/sys/kernel/random/uuid)" --arg q "$2" '{inputs:$q, id:$id, is_retry:false}')
	curl -sN --max-time "${WALK_TURN_TIMEOUT:-300}" -c "$jar" -b "$jar" -H "origin: $BASE" \
		-F "data=$data" "$BASE/conversation/$cid" > "$tmp/turn" || fail "the turn request failed (curl exit $?)"
	jq -eRs '[split("\n")[] | fromjson? | select(.type == "finalAnswer")] | length > 0' < "$tmp/turn" > /dev/null ||
		{ head -c 1500 "$tmp/turn" >&2; fail "the turn in $cid ended without a final answer"; }
	echo "$cid"
}

continue_turn() { # JAR CONVERSATION_ID QUESTION: a further turn in that conversation, after its last message
	local jar=$1 cid=$2 parent data
	parent=$(curl -sf --max-time 20 -b "$jar" -H "origin: $BASE" "$BASE/api/v2/conversations/$cid" |
		jq -r '.json.messages[-1].id // empty') || fail "GET conversation $cid failed"
	[ -n "$parent" ] || fail "conversation $cid has no last message to answer after"
	data=$(jq -cn --arg id "$parent" --arg q "$3" '{inputs:$q, id:$id, is_retry:false}')
	curl -sN --max-time "${WALK_TURN_TIMEOUT:-300}" -c "$jar" -b "$jar" -H "origin: $BASE" \
		-F "data=$data" "$BASE/conversation/$cid" > "$tmp/turn" || fail "the turn request failed (curl exit $?)"
	jq -eRs '[split("\n")[] | fromjson? | select(.type == "finalAnswer")] | length > 0' < "$tmp/turn" > /dev/null ||
		{ head -c 1500 "$tmp/turn" >&2; fail "the further turn in $cid ended without a final answer"; }
}

# setup_code: the first account's setup code from this stack's .env, as deploy/first-sign-up-code.sh works
# it out. Inline, because the walks run from a copy outside the checkout.
setup_code() {
	printf '%s' alpha-first-sign-up |
		openssl dgst -sha256 -hmac "$(sed -n 's/^BETTER_AUTH_SECRET=//p' .env | tail -n 1)" -r | cut -c1-12
}
auth() { # JAR PATH BODY: Better Auth answers only under its own base path, which the reroute keeps
	local code
	code=$(curl -s -o "$tmp/auth" -w '%{http_code}' --max-time 20 -c "$1" -b "$1" -H "origin: $BASE" \
		-H "x-alpha-setup-code: $(setup_code)" \
		-H 'content-type: application/json' -d "$3" "$BASE/chat/api/auth/$2")
	[ "$code" = 200 ] || fail "$2 answered HTTP $code: $(head -c 300 "$tmp/auth")"
}

# seed_conversations STATE: a guest's and a new account's conversation, one answered turn each, read back
# and written to STATE as guest.{jar,id,json} and user.{jar,id,json}. The account's conversation must be
# stored against an account and the guest's against none.
# seed_account STATE is the account's half, for the session already in user.jar.
seed_conversations() {
	local state=$1 cid email password
	cid=$(turn "$state/guest.jar" "Reply with one short sentence: what colour is a clear daytime sky?")
	echo "$cid" > "$state/guest.id"
	read_back "$state/guest.jar" "$cid" > "$state/guest.json" || fail "the guest cannot read $cid: $(cat "$state/guest.json")"
	[ "$(jq '.messages | length' "$state/guest.json")" -ge 2 ] || fail "guest conversation $cid holds fewer than two messages"
	[ "$(sql "select user_id is null from conversations where id = '$cid'")" = t ] || fail "guest conversation $cid is stored against an account"
	echo "ok   guest conversation $cid: $(jq -c '[.messages[].from]' "$state/guest.json")"

	email="walk-$(date +%s)@example.org"
	password="walk-$(cat /proc/sys/kernel/random/uuid)"
	auth "$state/user.jar" sign-up/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p, name:"Self-host walk"}')"
	: > "$state/user.jar"
	auth "$state/user.jar" sign-in/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p}')"
	seed_account "$state"
}
seed_account() {
	local state=$1 cid
	cid=$(turn "$state/user.jar" "Reply with one short sentence: what is two plus two?")
	echo "$cid" > "$state/user.id"
	read_back "$state/user.jar" "$cid" > "$state/user.json" || fail "the account cannot read $cid: $(cat "$state/user.json")"
	[ "$(jq '.messages | length' "$state/user.json")" -ge 2 ] || fail "account conversation $cid holds fewer than two messages"
	[ "$(sql "select user_id is not null from conversations where id = '$cid'")" = t ] || fail "account conversation $cid is stored against no account"
	echo "ok   signed-in conversation $cid, stored against the account: $(jq -c '[.messages[].from]' "$state/user.json")"
}

# check_conversations STATE [WHO...]: the conversations of guest and user, or of those named, read back
# unchanged, each with the cookie from before.
check_conversations() {
	local state=$1 who cid after
	shift
	[ "$#" -gt 0 ] || set -- guest user
	for who in "$@"; do
		cid=$(cat "$state/$who.id")
		after=$(read_back "$state/$who.jar" "$cid") || fail "the $who cannot read $cid: $after"
		[ "$after" = "$(cat "$state/$who.json")" ] ||
			fail "the $who conversation $cid changed: before $(cat "$state/$who.json"), after $after"
		echo "ok   $who conversation $cid reads back unchanged with the cookie from before"
	done
}
