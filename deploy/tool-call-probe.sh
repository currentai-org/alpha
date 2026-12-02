#!/usr/bin/env bash
# Ask every chat model an OpenAI-compatible endpoint lists for one tool call, five times each, and
# record how many of the five came back as real `tool_calls`. Alpha reads the results file: a model
# with 5 of 5 runs on the native tool path, and a model that answered without a tool call or with a
# 4xx is not offered (web/src/lib/chat/server/toolCallProbe.ts). A model that only ever answered 5xx
# is recorded as unavailable and keeps its place, since an outage says nothing about tool calls.
#
#   PROBE_BASE_URL=https://gateway.example/v1 PROBE_API_KEY=… deploy/tool-call-probe.sh
#   … deploy/tool-call-probe.sh mistralai/mistral-large-4 BSC-LT/ALIA-40b-instruct   # only these
#   PROBE_GATEWAY='the Public AI gateway' …   # how the results file names the endpoint (never its host)
#   PROBE_RESULTS=path.json …                 # where to write (default web/config/tool-call-probe.json)
#
# With no model named it probes every id the endpoint's /models lists, less embedding and rerank
# models. The key goes to curl on stdin and is never printed or put on a command line. Exits 1 when a
# model that was not already recorded as failing (and is not one of the file's `exceptions`) gets
# fewer than 5 of 5 tool calls, so the offered list changed and the file needs a commit. Needs curl and jq.
set -euo pipefail

: "${PROBE_BASE_URL:?set PROBE_BASE_URL to an OpenAI-compatible base URL}"
: "${PROBE_API_KEY:?set PROBE_API_KEY}"
BASE="${PROBE_BASE_URL%/}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RESULTS="${PROBE_RESULTS:-$ROOT/web/config/tool-call-probe.json}"
GATEWAY="${PROBE_GATEWAY:-an OpenAI-compatible endpoint}"
RUNS="${PROBE_RUNS:-5}"
PARALLEL="${PROBE_PARALLEL:-6}"
# A 5xx or a timeout is retried this many times before it counts as one unavailable attempt.
RETRIES="${PROBE_RETRIES:-3}"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# curl reads the auth header from a config on stdin, so the key is in no argv.
authed() { printf 'header = "Authorization: Bearer %s"\n' "$PROBE_API_KEY" | curl -K - "$@"; }

if [ "$#" -gt 0 ]; then
	models=("$@")
else
	authed -sS --max-time 30 "$BASE/models" -o "$tmp/models.json"
	mapfile -t models < <(jq -r '.data[].id' "$tmp/models.json" | grep -viE 'embed|rerank' | sort -f)
fi
[ "${#models[@]}" -gt 0 ] || { echo "no models to probe" >&2; exit 1; }

probe_one() {
	local m="$1" safe out body code tries kind ok=0 n4=0 n5=0 none=0 i
	safe="${m//[^A-Za-z0-9._-]/_}"
	body="$tmp/body-$safe.json"
	jq -n --arg m "$m" '{model:$m,max_tokens:2048,messages:[{role:"user",content:"What is the weather in Lisbon right now? Use the tool."}],tools:[{type:"function",function:{name:"get_weather",description:"Current weather for a city",parameters:{type:"object",properties:{city:{type:"string"}},required:["city"]}}}],tool_choice:"auto"}' >"$body"
	for ((i = 1; i <= RUNS; i++)); do
		out="$tmp/resp-$safe-$i.json"
		for ((tries = 0; tries <= RETRIES; tries++)); do
			code=$(authed -sS --max-time 120 "$BASE/chat/completions" -H 'Content-Type: application/json' \
				--data-binary "@$body" -o "$out" -w '%{http_code}' 2>/dev/null) || code=000
			case "$code" in 5* | 000) sleep $((5 * (tries + 1))) ;; *) break ;; esac
		done
		case "$code" in
		2*)
			if jq -e '(.choices[0].message.tool_calls // []) | length > 0' "$out" >/dev/null 2>&1; then
				ok=$((ok + 1))
			else
				none=$((none + 1))
			fi
			;;
		4*) n4=$((n4 + 1)) ;;
		*) n5=$((n5 + 1)) ;;
		esac
	done
	if [ "$ok" -eq "$RUNS" ]; then
		kind=pass
	elif [ $((none + n4)) -gt 0 ]; then
		kind=fail
	else
		kind=unavailable
	fi
	jq -n --arg m "$m" --arg v "$kind" --argjson k "$ok" --argjson n "$RUNS" --argjson a "$none" \
		--argjson b "$n4" --argjson c "$n5" \
		'{($m): {k:$k, n:$n, verdict:$v, failures:{no_tool_call:$a, http_4xx:$b, http_5xx:$c}}}' >"$tmp/row-$safe.json"
	echo "$m $ok/$RUNS $kind (no_tool_call=$none http_4xx=$n4 http_5xx=$n5)"
}
export -f probe_one authed
export tmp BASE RUNS RETRIES PROBE_API_KEY

# shellcheck disable=SC2016 # $1 expands in the child bash, not here
printf '%s\n' "${models[@]}" | xargs -P "$PARALLEL" -I{} bash -c 'probe_one "$1"' _ {}

previous='{"exceptions":[],"models":{}}'
[ -f "$RESULTS" ] && previous=$(cat "$RESULTS")
jq -s 'add' "$tmp"/row-*.json >"$tmp/rows.json"

jq --argjson prev "$previous" --slurpfile rows "$tmp/rows.json" --arg gw "$GATEWAY" --arg at "$(date -u +%Y-%m-%d)" --argjson runs "$RUNS" '
	{
		about: "Tool-call probe: deploy/tool-call-probe.sh. k of n identical requests that came back with tool_calls. pass = n of n (native tool path); fail = an answer without a tool call or a 4xx (not offered); unavailable = only 5xx or timeouts (left as it is). Exceptions are offered as they are whatever they score. Excluded models are not offered whatever they score, each for the reason given.",
		gateway: $gw,
		ranAt: $at,
		runs: $runs,
		exceptions: ($prev.exceptions // []),
		excluded: ($prev.excluded // {}),
		models: (
			($prev.models // {}) as $old
			# An unavailable run keeps what an earlier run recorded, so an outage moves no model.
			| ($rows[0] | with_entries(select(.value.verdict != "unavailable" or ($old[.key] == null)))) as $new
			| ($old + $new) | to_entries | sort_by(.key | ascii_downcase) | from_entries
		)
	}' -n >"$tmp/out.json"

# New failures: a model that failed now but was not recorded as failing before, other than an exception.
newly=$(jq -r --argjson prev "$previous" --slurpfile rows "$tmp/rows.json" '
	(($prev.exceptions // []) + ($prev.excluded // {} | keys) | map(ascii_downcase)) as $ex
	| $rows[0] | to_entries[]
	| select(.value.k < .value.n)
	| select((.key | ascii_downcase | split("/") | last) as $k | ($ex | map(split("/") | last) | index($k)) | not)
	| select(($prev.models[.key].verdict // "") != "fail")
	| "\(.key) \(.value.k)/\(.value.n) \(.value.verdict)"' -n)

mv "$tmp/out.json" "$RESULTS"
echo "wrote $RESULTS"
if [ -n "$newly" ]; then
	echo "fewer than $RUNS of $RUNS tool calls on a model not already recorded as failing:" >&2
	echo "$newly" >&2
	exit 1
fi
