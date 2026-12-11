#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read what run sets
# Checks outcome.sh: a review that did not happen never ends green. Run by ci.yml's workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
# run KEY=VALUE...: the status for an insider's revision that was reviewed, with these changes.
run() {
	local out
	out=$(env -i PATH="$PATH" REVIEW=yes STATUS_NOW=none STATUS_IF_POSTED=success HAS_KEY=1 POSTED=1 "$@" "$here/outcome.sh" status)
	state=$(sed -n 's/^state=//p' <<< "$out") desc=$(sed -n 's/^desc=//p' <<< "$out")
}
# posted LOGIN UPDATED BODY: how many comments count for a run that started at 12:00.
posted() {
	jq -n --arg u "$1" --arg t "$2" --arg b "$3" '[{user: {login: $u}, updated_at: $t, body: $b}]' \
		| env -i PATH="$PATH" STARTED=2026-01-01T12:00:00Z "$here/outcome.sh" posted
}
guide=$'## PR Reviewer Guide\n\n<!-- pr-agent:review:full -->\n\nNo major issues'

run
check "a posted review on an insider's revision is success" '[ "$state" = success ]'
run STATUS_IF_POSTED=pending
check "a posted review on an outsider's revision still waits for a person" '[ "$state" = pending ] && [[ "$desc" == *approval* ]]'
run POSTED=
check "a model that posted nothing is a failure" '[ "$state" = failure ] && [[ "$desc" == *"No review was posted"* ]]'
run HAS_KEY= POSTED=
check "no model key is a failure, since nothing was reviewed" '[ "$state" = failure ] && [[ "$desc" == *"No model key"* ]]'
run HAS_KEY= POSTED= STATUS_IF_POSTED=pending
check "no model key is a failure on an outsider's revision too" '[ "$state" = failure ]'
run REVIEW= STATUS_IF_POSTED= HAS_KEY= POSTED=
check "a run that could not decide is a failure" '[ "$state" = failure ]'
run REVIEW=no STATUS_NOW=pending REASON="waits for review-ok" HAS_KEY= POSTED=
check "a revision not due a review keeps the status decide.sh gave it" '[ "$state" = pending ] && [ "$desc" = "waits for review-ok" ]'
run REVIEW=no STATUS_NOW=none HAS_KEY= POSTED=
check "a run for an older revision sets no status" '[ "$state" = none ]'

check "PR-Agent's comment from this run counts" '[ "$(posted "github-actions[bot]" 2026-01-01T12:01:00Z "$guide")" = 1 ]'
check "the other reviewer's comment does not count, though the same account posts it" '[ "$(posted "github-actions[bot]" 2026-01-01T12:01:00Z "<!-- pr-review --> no blocking findings")" = 0 ]'
check "the other reviewer quoting PR-Agent's marker does not count" '[ "$(posted "github-actions[bot]" 2026-01-01T12:01:00Z "<!-- pr-review --> saw <!-- pr-agent:review:full -->")" = 0 ]'
check "PR-Agent's comment from an earlier run does not count" '[ "$(posted "github-actions[bot]" 2026-01-01T11:59:00Z "$guide")" = 0 ]'
check "a person's comment does not count" '[ "$(posted someone 2026-01-01T12:01:00Z "$guide")" = 0 ]'

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
