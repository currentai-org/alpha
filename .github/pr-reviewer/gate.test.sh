#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read rc and decision
# Checks gate.sh's decision for each kind of author, event and label sender. Run by ci.yml's
# workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
# gate ACTION ASSOCIATION [LABEL] [HAS_LABEL] [PERMISSION] [DRAFT]: run the gate, keep its exit and decision.
gate() {
	: > "$dir/out"
	ACTION=$1 ASSOCIATION=$2 LABEL=${3:-} HAS_LABEL=${4:-false} PERMISSION=${5:-} DRAFT=${6:-false} \
		GITHUB_OUTPUT="$dir/out" "$here/gate.sh" > "$dir/log" 2>&1
	rc=$?
	decision=$(sed -n 's/^decision=//p' "$dir/out")
}

for association in NONE CONTRIBUTOR FIRST_TIME_CONTRIBUTOR FIRST_TIMER; do
	gate opened "$association"
	check "an outsider's ($association) opened pull request is skipped" '[ "$rc" = 0 ] && [ "$decision" = skip-notice ]'
done
gate synchronize NONE
check "an outsider's synchronize without the label is skipped" '[ "$decision" = skip-notice ]'
gate reopened CONTRIBUTOR
check "an outsider's reopened pull request is skipped" '[ "$decision" = skip-notice ]'
gate ready_for_review NONE
check "an outsider's ready_for_review is skipped" '[ "$decision" = skip-notice ]'

for permission in read triage none ""; do
	gate labeled NONE review-ok true "$permission"
	check "review-ok added by a '${permission:-unlooked-up}' sender is skipped" '[ "$decision" = skip-notice ]'
done
for permission in write maintain admin; do
	gate labeled NONE review-ok true "$permission"
	check "review-ok added by a $permission sender runs" '[ "$decision" = run ]'
done
gate labeled NONE release-note true write
check "another label added by a writer is skipped" '[ "$decision" = skip-notice ]'
gate labeled NONE review-ok true write true
check "review-ok on a draft is skipped" '[ "$decision" = skip-notice ]'

for association in OWNER MEMBER COLLABORATOR; do
	for action in opened reopened ready_for_review synchronize; do
		gate "$action" "$association"
		check "a $association's $action runs" '[ "$decision" = run ]'
	done
done
gate opened MEMBER "" false "" true
check "a member's draft is skipped" '[ "$decision" = skip-notice ]'
gate labeled MEMBER review-ok true read
check "review-ok on a member's pull request runs" '[ "$decision" = run ]'
gate edited MEMBER
check "an event that is not a review trigger is skipped" '[ "$decision" = skip-notice ]'

gate synchronize NONE "" true
check "an outsider's synchronize removes the label" '[ "$rc" = 0 ] && [ "$decision" = remove-label ]'
gate synchronize FIRST_TIME_CONTRIBUTOR "" true "" true
check "an outsider's synchronize removes the label on a draft too" '[ "$decision" = remove-label ]'
gate synchronize MEMBER "" true
check "a member's synchronize keeps the label and runs" '[ "$decision" = run ]'

[ "$failures" = 0 ] || { echo "$failures case(s) failed"; cat "$dir/log"; exit 1; }
echo "all cases pass"
