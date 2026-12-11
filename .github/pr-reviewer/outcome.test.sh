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
	out=$(env -i PATH="$PATH" REVIEW=yes STATUS_NOW=none STATUS_IF_POSTED=success HAS_KEY=1 POSTED=1 SERIOUS=0 "$@" "$here/outcome.sh" status)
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

run SERIOUS=0
check "a review whose findings are all minor is success" '[ "$state" = success ] && [ "$desc" = "Review posted" ]'
run SERIOUS=2
check "a serious finding is a failure" '[ "$state" = failure ] && [[ "$desc" == *"serious findings: 2"* ]]'
run SERIOUS=
check "findings that could not be read are a failure" '[ "$state" = failure ]'
run SERIOUS=2 STATUS_IF_POSTED=pending
check "a serious finding fails an outsider's revision too" '[ "$state" = failure ]'
run SERIOUS=2 FALLBACK=1
check "the fallback model's serious finding is named and fails nothing" '[ "$state" = success ] && [[ "$desc" == *"serious findings: 2 (not blocking)"* ]]'
run SERIOUS=0 FALLBACK=1
check "a pass from the fallback model says the main one did not review" '[ "$state" = success ] && [[ "$desc" == *"fallback model, not the main one"* ]]'
run SERIOUS=0 FALLBACK=1 STATUS_IF_POSTED=pending
check "so does a wait for approval after the fallback model" '[ "$state" = pending ] && [[ "$desc" == *"fallback model"*approval* ]]'
run SERIOUS= FALLBACK=1
check "the fallback model's unreadable findings fail nothing" '[ "$state" = success ]'
run SERIOUS=2 FALLBACK=1 STATUS_IF_POSTED=pending
check "the status text fits in a commit status" '[ "${#desc}" -le 140 ]'
run POSTED= FALLBACK=1
check "neither model posting is a failure" '[ "$state" = failure ]'

check "PR-Agent's comment from this run counts" '[ "$(posted "github-actions[bot]" 2026-01-01T12:01:00Z "$guide")" = 1 ]'
check "the other reviewer's comment does not count, though the same account posts it" '[ "$(posted "github-actions[bot]" 2026-01-01T12:01:00Z "<!-- pr-review --> no blocking findings")" = 0 ]'
check "the other reviewer quoting PR-Agent's marker does not count" '[ "$(posted "github-actions[bot]" 2026-01-01T12:01:00Z "<!-- pr-review --> saw <!-- pr-agent:review:full -->")" = 0 ]'
check "PR-Agent's comment from an earlier run does not count" '[ "$(posted "github-actions[bot]" 2026-01-01T11:59:00Z "$guide")" = 0 ]'
check "a person's comment does not count" '[ "$(posted someone 2026-01-01T12:01:00Z "$guide")" = 0 ]'

# serious FINDING...: how many of a comment's findings count. Each is "STATE HEAD TITLE".
serious() {
	local f state='{"findings":[]}'
	for f in "$@"; do
		state=$(jq -c --arg f "$f" '($f | split(" ")) as $w | .findings += [{state: $w[0], last_seen_head_sha: $w[1],
			body: ("**" + ($w[2:] | join(" ")) + "**\n\nWhat breaks.")}]' <<< "$state")
	done
	comment "$guide"$'\n\n<!-- pr-agent-review-state:v1\n'"$state"$'\n-->'
}
# comment BODY: how many serious findings a comment of PR-Agent's with that body counts as.
comment() {
	jq -n --arg b "$1" '[{user: {login: "github-actions[bot]"}, updated_at: "2026-01-01T12:01:00Z", body: $b}]' \
		| env -i PATH="$PATH" STARTED=2026-01-01T12:00:00Z HEAD_SHA=abc "$here/outcome.sh" serious
}
check "a finding the model calls serious counts" '[ "$(serious "ACTIVE abc Serious: Quota bypass")" = 1 ]'
check "a finding it calls minor does not" '[ "$(serious "ACTIVE abc Minor: Vacuous test")" = 0 ]'
check "a finding it calls neither counts" '[ "$(serious "ACTIVE abc Minority report")" = 1 ]'
check "a finding a later push resolved does not count" '[ "$(serious "RESOLVED abc Serious: Quota bypass")" = 0 ]'
check "a finding last seen on an older revision does not count" '[ "$(serious "ACTIVE old Serious: Quota bypass")" = 0 ]'
check "each serious finding counts" '[ "$(serious "ACTIVE abc Serious: A" "ACTIVE abc Minor: B" "ACTIVE abc Serious: C")" = 2 ]'
check "a review with no findings counts none" '[ "$(comment "$guide")" = 0 ]'
check "a security concern with no finding beside it counts as one" '[ "$(comment "$guide <strong>Security concerns</strong> a token is logged")" = 1 ]'
check "listed findings whose state cannot be read count as one" '[ "$(comment "$guide Recommended focus areas for review")" = 1 ]'

[ "$failures" = 0 ] || { echo "$failures failed"; exit 1; }
