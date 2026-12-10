#!/usr/bin/env bash
# shellcheck disable=SC2016 # the stand-in's body expands later, where it runs
# Checks deploy/smoke.sh's verdict on one turn's stream without a server: a stand-in curl serves the
# newline-delimited frames in smoke-fixtures/ as the turn. A turn that called tools and wrote no text
# after the last call (only narration between calls), left narration in the answer, or left a reasoning
# block open over its answer must fail, whatever its sources; a turn that wrote its answer after the
# last call, or called no tool, must pass. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/bin"
cat > "$dir/bin/curl" <<'STUB'
#!/usr/bin/env bash
url=${*: -1}
case "$url" in
*/healthcheck) out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done; [ -z "$out" ] || : > "$out"; printf 200 ;;
*/api/models) out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
	if [ "${MODELS_CODE:-200}" = 200 ]; then echo '[{"id":"stub-model"}]' > "$out"; else : > "$out"; fi; printf '%s' "${MODELS_CODE:-200}" ;;
*/conversation) echo '{"conversationId":"c1"}' ;;
*/conversation/c1) cat "$FIXTURE" ;;
esac
STUB
chmod +x "$dir/bin/curl"

failed=0
check() { # name fixture expected-exit expected-text
	local code=0 log="$dir/log"
	PATH="$dir/bin:$PATH" FIXTURE="smoke-fixtures/$2.ndjson" SMOKE_BASE=http://stub ./smoke.sh > "$log" 2>&1 || code=$?
	if [ "$code" = "$3" ] && grep -qF -- "$4" "$log"; then
		echo "ok   $1"
	else
		echo "FAIL $1: exit $code, wanted $3 with '$4'" >&2; cat "$log" >&2; failed=1
	fi
}
check "tool narration with no text after the last call fails" narration-only 1 "SMOKE FAIL: answer is only tool narration"
check "an answer after the last tool call, with the narration in reasoning, passes" narrated-then-answered 0 "SMOKE PASS"
check "narration between tool rounds left in the answer fails" narration-kept-in-answer 1 "SMOKE FAIL: tool narration is in the answer the reader sees"
check "a reply that is all reasoning fails" reasoning-only 1 "SMOKE FAIL: empty answer: the reply was"
check "an answer inside a reasoning block left open fails" reasoning-left-open 1 "SMOKE FAIL: the reply ends inside an unclosed reasoning block"
check "a turn that called no tool passes" no-tools 0 "SMOKE PASS"
MODELS_CODE=302 check "a model list redirected to sign in fails naming the redirect" no-tools 1 "SMOKE FAIL: GET /chat/api/models returned 302, not 200"
exit "$failed"
