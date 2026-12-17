#!/usr/bin/env bash
# Smoke one running Alpha web container: the health check, the model list, then one chat
# turn as a signed-out guest (or, with SMOKE_EMAIL, as that account), requiring a non-empty answer that no safety screen declined. Exits 3
# when a safety screen declined the turn and 1 on any other failure, so a caller can retry an error
# without retrying a decline.
#
#   deploy/smoke.sh                                  # against http://localhost:3000
#   SMOKE_BASE=https://alpha.example deploy/smoke.sh
#   SMOKE_EXPECT='fixed sentence' deploy/smoke.sh    # also require the answer to contain this text
#   SMOKE_CHAT_PATH= deploy/smoke.sh                 # a chat-surface build: chat at the root, not /chat
#   SMOKE_SECOND_PROMPT='...' deploy/smoke.sh        # then a follow-up turn in the same conversation, report-only
#   SMOKE_HEADER='name: value' deploy/smoke.sh       # send one more header on every request (a Vercel bypass)
#   SMOKE_WEB_SEARCH=always deploy/smoke.sh          # search the web first; the answer must cite a source
#   SMOKE_DELETE=1 deploy/smoke.sh                   # delete the conversation on every exit, so a scheduled probe leaves no rows
#   SMOKE_MODEL=mistral-large-2610 deploy/smoke.sh   # ask this model, not the first one the model list names
#   SMOKE_SIGN_IN=1 ./smoke.sh                      # sign in first as the first ALPHA_ADMIN_EMAILS address in ./.env
#   SMOKE_EMAIL=you@example.org deploy/smoke.sh      # ...or as this address (guest chat is off on a fresh stack); with no such
#                                                    # account yet, create it. Asks for the password, or reads SMOKE_PASSWORD
#   SMOKE_JAR=jar deploy/smoke.sh                    # send this cookie jar's session, a signed-in member's, not a new guest's
#
# Each turn prints how long its first word and its whole answer took, measured from the request.
#
# .github/workflows/web-image.yml runs it against the image it just built, with e2e/local's upstream
# stub as the model; selfhost/smoke.sh runs it against the self-host compose stack. Needs curl and jq.
set -euo pipefail

BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
# Where chat's routes are: /chat on the site build, the root on a chat-surface one. `-`, not `:-`, so
# an empty value means the root.
CHAT="${SMOKE_CHAT_PATH-/chat}"
# With web search asked for, the default asks for a current fact, so the answer has a reason to cite what the
# search found: a model answers the capital of France from memory and cites nothing.
if [ -n "${SMOKE_WEB_SEARCH:-}" ]; then
	PROMPT="${SMOKE_PROMPT:-Search the web and cite your source: what is the latest stable Linux kernel version?}"
else
	PROMPT="${SMOKE_PROMPT:-Reply with one short sentence: what is the capital of France?}"
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
jar="${SMOKE_JAR:-$tmp/jar}"
out="$tmp/turn"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
declined() { echo "SMOKE FAIL: $*" >&2; exit 3; }
hdr=()
[ -z "${SMOKE_HEADER:-}" ] || hdr=(-H "$SMOKE_HEADER")

# 1. The app can serve a turn: the healthcheck is 200 only once the model registry can.
code=""
for _ in $(seq 1 "${SMOKE_READY_TRIES:-60}"); do
	code=$(curl -s "${hdr[@]}" -o "$tmp/health" -w '%{http_code}' --max-time 10 "$BASE$CHAT/healthcheck" || true)
	[ "$code" = 200 ] && break
	sleep 5
done
[ "$code" = 200 ] || { head -c 500 "$tmp/health" >&2 || true; fail "GET $CHAT/healthcheck never returned 200 (last: $code)"; }
echo "ok   $CHAT/healthcheck 200"

# 1a. With SMOKE_EMAIL, a session for that account. A stack with no mailer lets one password account be created,
#     the operator's, so an address with no account is signed up and then signed in.
auth() { # PATH BODY-FILTER: the status of one sign-in call. jq reads the password from its environment, and the body goes in on stdin.
	# Better Auth answers under /chat/api/auth on both surfaces.
	EMAIL="$SMOKE_EMAIL" PASSWORD="$SMOKE_PASSWORD" jq -cn "$2" |
		curl -s "${hdr[@]}" "${setup_hdr[@]}" -o "$tmp/auth" -w '%{http_code}' --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" \
			-H 'content-type: application/json' --data-binary @- "$BASE/chat/api/auth/$1"
}
# The first account on a stack with no mailer needs the setup code, worked out from this directory's .env.
setup_hdr=()
if setup_code=$("$(dirname "$0")/first-sign-up-code.sh" .env 2>/dev/null); then setup_hdr=(-H "x-alpha-setup-code: $setup_code"); fi
if [ -n "${SMOKE_SIGN_IN:-}" ] && [ -z "${SMOKE_EMAIL:-}" ]; then
	SMOKE_EMAIL=$(sed -n 's/^ALPHA_ADMIN_EMAILS=//p' .env 2>/dev/null | tail -n 1 | cut -d, -f1 | tr -d '"[:space:]') || SMOKE_EMAIL=""
	[ -n "$SMOKE_EMAIL" ] || fail "SMOKE_SIGN_IN needs your address: add ALPHA_ADMIN_EMAILS=you@example.org to $PWD/.env, or set SMOKE_EMAIL"
fi
if [ -n "${SMOKE_EMAIL:-}" ]; then
	if [ -z "${SMOKE_PASSWORD:-}" ]; then
		[ -t 0 ] || fail "SMOKE_EMAIL is set with no SMOKE_PASSWORD, and there is no terminal to ask on"
		read -rsp "Password for $SMOKE_EMAIL: " SMOKE_PASSWORD && echo
	fi
	login='{email: env.EMAIL, password: env.PASSWORD}'
	code=$(auth sign-in/email "$login") || true
	if [ "$code" = 401 ]; then
		code=$(auth sign-up/email '{email: env.EMAIL, password: env.PASSWORD, name: (env.EMAIL | split("@")[0])}') || true
		[ "$code" = 200 ] || fail "could not sign in as $SMOKE_EMAIL or create that account: a wrong password, or sign-up is closed because the stack already has an account (HTTP $code: $(jq -r '.message // empty' "$tmp/auth" 2>/dev/null || true))"
		echo "ok   created the account $SMOKE_EMAIL"
		code=$(auth sign-in/email "$login") || true
	fi
	[ "$code" = 200 ] || fail "signing in as $SMOKE_EMAIL answered HTTP $code"
	role=$(curl -s "${hdr[@]}" --max-time 20 -b "$jar" "$BASE/chat/api/auth/get-session" | jq -r '.user.role // "user"' 2>/dev/null) || role=""
	echo "ok   signed in as $SMOKE_EMAIL (${role:-role unknown})"
fi

# 2. The model list.
# Sent with the jar: with guest chat off, a request with no session is redirected to sign in, and a
# redirect's empty body would read as "no model advertised".
code=$(curl -s "${hdr[@]}" -o "$tmp/models" -w '%{http_code}' --max-time 20 -b "$jar" "$BASE$CHAT/api/models") || fail "GET $CHAT/api/models failed"
[ "$code" = 200 ] || fail "GET $CHAT/api/models returned $code, not 200 (a 302 means guest chat is off: set SMOKE_SIGN_IN=1 to sign in, or to create the first account)"
models=$(cat "$tmp/models")
model=${SMOKE_MODEL:-$(jq -r '.[0].id // .[0].name // empty' <<<"$models")}
[ -n "$model" ] || fail "no model advertised: $(head -c 500 <<<"$models")"
echo "ok   model $model"

# 3. A conversation. A guest's POST mints the session cookie.
cid=$(curl -sf "${hdr[@]}" --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE$CHAT/conversation" | jq -r '.conversationId // empty') \
	|| fail "POST $CHAT/conversation failed"
[ -n "$cid" ] || fail "no conversationId"
echo "ok   conversation $cid"
if [ "${SMOKE_DELETE:-}" = 1 ]; then
	# Best-effort, and on every exit path: a failed delete is reported and never changes the verdict.
	trap 'code=$(curl -s "${hdr[@]}" -o /dev/null -w "%{http_code}" --max-time 20 -b "$jar" -H "origin: $BASE" -X DELETE "$BASE$CHAT/conversation/$cid" || true)
		echo "delete conversation $cid: $code"; rm -rf "$tmp"' EXIT
fi

# 4. A turn, streamed as newline-delimited JSON, each line stamped with when it arrived. turn PROMPT PARENT
#    ASSISTANT_ID writes $out and sets answer, reasoning_chars, err, first_s (first stream token) and total_s, both
#    from the request. The reply is the finalAnswer frame's text, or the stream tokens joined when no finalAnswer
#    arrives. A thinking model's reply opens with its reasoning in <think>…</think>, which the chat page shows in
#    a collapsed panel and never as the answer, so answer is the reply with those blocks (and an unclosed one at
#    the end) removed, as the page shows it, and reasoning_chars counts what they held. A turn that called tools
#    streams its text in rounds, and a tool call is marked by a searchProgress, mcpCall or calculation frame
#    (textGeneration/generate.ts emits them); tool_frames counts them and after_tools is the reply's text
#    after the last one, without reasoning: the final answer, where the text before is the model narrating
#    between calls.
turn() {
	local data t0 code=0
	data=$(jq -cn --arg p "$1" --arg id "$2" --arg a "$3" --arg ws "${SMOKE_WEB_SEARCH:-}" \
		'{inputs:$p, id:$id, is_retry:false, newMessageIds:{assistant:$a}} + (if $ws == "" then {} else {webSearchMode:$ws} end)')
	t0=$EPOCHREALTIME
	curl -sN "${hdr[@]}" --max-time "${SMOKE_TURN_TIMEOUT:-180}" -c "$jar" -b "$jar" -H "origin: $BASE" \
		-F "data=$data" "$BASE$CHAT/conversation/$cid" |
		while IFS= read -r line; do printf '%s\t%s\n' "$EPOCHREALTIME" "$line"; done > "$out.stamped" || code=$?
	cut -f2- "$out.stamped" > "$out"
	reply=$(jq -rRs '[split("\n")[] | fromjson? ] as $ev
		| ($ev | map(select(.type=="finalAnswer") | .text) | last)
		// ($ev | map(select(.type=="stream") | .token) | join(""))' < "$out")
	answer=$(jq -rn --arg r "$reply" '$r | gsub("<think>[\\s\\S]*?</think>"; "") | sub("<think>[\\s\\S]*"; "") | sub("^\\s+"; "")')
	reasoning_chars=$(jq -rn --arg r "$reply" '[$r | scan("<think>([\\s\\S]*?)(?:</think>|\\z)") | .[0] | length] | add // 0')
	tool_frames=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="searchProgress" or .type=="mcpCall" or .type=="calculation")] | length' < "$out")
	stream_frames=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="stream")] | length' < "$out")
	after_tools=$(jq -rRs '[split("\n")[] | fromjson?] as $ev
		| ([$ev | to_entries[] | select(.value.type == "searchProgress" or .value.type == "mcpCall" or .value.type == "calculation") | .key] | last // -1) as $i
		| $ev[$i + 1:] | map(select(.type == "stream") | .token) | join("")
		| gsub("<think>[\\s\\S]*?</think>"; "") | sub("^[\\s\\S]*?</think>"; "") | sub("<think>[\\s\\S]*"; "")' < "$out")
	err=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="status" and .status=="error") | .message] | first // empty' < "$out")
	# A safety decline streams a `safety` (input screen) or `outputSafety` (answer screen) update, then its
	# decline copy as the final answer. That copy is not empty, so it is checked on its own.
	declined=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="safety" or .type=="outputSafety") | "\(.type) \(.kind // "")"] | first // empty' < "$out")
	first_s=$(jq -rRs --argjson t0 "$t0" '[split("\n")[] | select(length > 0) | split("\t") as [$t, $l]
		| select(($l | fromjson? | .type) == "stream") | ($t | tonumber) - $t0] | first // empty | . * 10 | round / 10' < "$out.stamped")
	total_s=$(jq -rRs --argjson t0 "$t0" '[split("\n")[] | select(length > 0) | split("\t")[0] | tonumber] | last // empty
		| . - $t0 | . * 10 | round / 10' < "$out.stamped")
	return "$code"
}
newid() { cat /proc/sys/kernel/random/uuid; }

first_answer_id=$(newid)
turn "$PROMPT" "$(newid)" "$first_answer_id" || fail "turn request failed (curl exit $?)"
[ -z "$err" ] || fail "the turn ended on an error: $err"
[ -z "$declined" ] || declined "the safety screen declined the turn ($declined), so no model answered it"
if [ -z "$(tr -d '[:space:]' <<<"$answer")" ]; then
	head -c 2000 "$out" >&2
	[ "$reasoning_chars" -eq 0 ] || fail "empty answer: the reply was $reasoning_chars chars of reasoning and no answer after it"
	fail "empty answer"
fi
# A turn that called tools and wrote nothing after the last call shows the reader only what the model said
# between calls ("the first search came back empty, so let me try again"), however many sources it cited.
if [ "$tool_frames" -gt 0 ] && [ "$stream_frames" -gt 0 ] && [ -z "$(tr -d '[:space:]' <<<"$after_tools")" ]; then
	fail "answer is only tool narration: no text after the last of $tool_frames tool frames: $answer"
fi
# A reasoning block left open hides everything after it, the answer included, so the reader sees only
# what came before it: a turn whose `</think>` was lost.
if [ "$(jq -rn --arg r "$reply" '($r | [scan("<think>")] | length) > ($r | [scan("</think>")] | length)')" = true ]; then
	fail "the reply ends inside an unclosed reasoning block, so the reader sees only the text before it: $answer"
fi
# On a turn that called tools, text the reader sees before the reply's last reasoning block was written
# between tool rounds ("the first searches came back empty, so let me try again"): narration, not answer.
if [ "$tool_frames" -gt 0 ]; then
	narration=$(jq -rn --arg r "$reply" '$r | split("<think>")[0:-1] | join("<think>") | gsub("<think>[\\s\\S]*?</think>"; "") | gsub("^\\s+|\\s+$"; "")')
	[ -z "$narration" ] || fail "tool narration is in the answer the reader sees: $narration"
fi
# The page splits out only text that opens with <think>, so a stray tag left in the answer is shown to the reader.
if grep -qiE '</?think>' <<<"$answer"; then
	fail "reasoning tags reached the answer a reader sees: $answer"
fi
if [ -n "${SMOKE_EXPECT:-}" ] && ! grep -qF -- "$SMOKE_EXPECT" <<<"$answer"; then
	fail "the answer does not contain the expected text: $answer"
fi
echo "ok   answer: $answer"
[ "$reasoning_chars" -eq 0 ] || echo "ok   reasoning: $reasoning_chars chars, not shown"
# With web search asked for, the answer must carry at least one source: search cites a page only once a
# reranker has scored it as relevant, so no source means no reranker, no search backend, or nothing relevant.
if [ -n "${SMOKE_WEB_SEARCH:-}" ]; then
	cited=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="webSearch") | .sources[]?] | "\(length) \(.[0].link // .[0].url // "")"' < "$out")
	[ "${cited%% *}" -gt 0 ] || { grep -o '"type":"[a-zA-Z]*"' "$out" | sort | uniq -c >&2; fail "web search was asked for and the answer cites no source"; }
	echo "ok   cited ${cited%% *} source(s), first ${cited#* }"
	# Every source by the number the answer cites it with, so a wrong answer can be traced to its page. A source
	# sent twice prints once.
	sources=$(jq -rRs '[split("\n")[] | fromjson? | select(.type=="webSearch") | .sources[]?]
		| unique_by([.n, .url])[] | "[\(.n)] \(.url)"' < "$out")
	sed 's/^/       /' <<<"$sources"
	if grep -qE '^\[[0-9]+\] https?://(/|$)' <<<"$sources"; then
		fail "a cited source's link names no site, so it opens nothing"
	fi
fi
echo "ok   turn 1: first word after ${first_s:-?} s, whole answer after ${total_s:-?} s"

# 5. Optionally a follow-up turn on the first answer, to time a turn whose prompt the model has mostly seen.
#    Report-only: what it prints is a measurement, and a failure here never fails the smoke.
if [ -n "${SMOKE_SECOND_PROMPT:-}" ]; then
	if turn "$SMOKE_SECOND_PROMPT" "$first_answer_id" "$(newid)" && [ -z "$err" ] && [ -z "$declined" ] && [ -n "$(tr -d '[:space:]' <<<"$answer")" ]; then
		echo "ok   turn 2: first word after ${first_s:-?} s, whole answer after ${total_s:-?} s"
	else
		echo "WARN turn 2 did not answer (report-only): ${err:-no answer}" >&2
	fi
fi
echo "SMOKE PASS"
