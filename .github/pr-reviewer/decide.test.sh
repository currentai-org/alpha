#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read what run sets
# Checks decide.sh for each kind of author, event, label and approval. Run by ci.yml's workflow-lint job.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }
out() { sed -n "s/^$1=//p" "$dir/out"; }
# run KEY=VALUE...: decide with these inputs over a same-repo, current, non-draft pull_request default.
run() {
	: > "$dir/out"
	env -i PATH="$PATH" EVENT=pull_request HEAD_MATCHES=true DRAFT=false FORK=false HAS_LABEL=false \
		GITHUB_OUTPUT="$dir/out" "$@" "$here/decide.sh" > "$dir/log" 2>&1
	rc=$?
	review=$(out review) consume=$(out consume) now=$(out status_now) posted=$(out status_if_posted)
}
# An outsider's pull request with review-ok from a writer, added after this revision.
outsider=(FORK=true AUTHOR_PERMISSION=read HAS_LABEL=true LABELER_PERMISSION=write LABEL_AFTER_HEAD=true)

run
check "a branch of this repository is reviewed, and a posted review is success" '[ "$rc" = 0 ] && [ "$review" = yes ] && [ "$posted" = success ] && [ "$consume" = no ]'
run FORK=true AUTHOR_PERMISSION=write
check "a fork by an author with write access is reviewed like a branch" '[ "$review" = yes ] && [ "$posted" = success ]'
run LOCKFILE_ONLY=true
check "a branch that changes only the lockfile passes without a model call, and its status says nothing was reviewed" '[ "$review" = no ] && [ "$now" = success ] && grep -q "^reason=Not reviewed" "$dir/out"'
run FORK=true AUTHOR_PERMISSION=read LOCKFILE_ONLY=true
check "an outsider's lockfile-only pull request still waits for a person" '[ "$review" = no ] && [ "$now" = pending ]'
run EVENT=pull_request_review HEAD_STATUS=success
check "an approval on an already reviewed branch leaves its status alone" '[ "$review" = no ] && [ "$now" = none ]'
run EVENT=pull_request_review
check "an approval's run that replaced a new revision's queued run still reviews that revision" '[ "$review" = yes ]'

for p in "" none read triage; do
	run FORK=true AUTHOR_PERMISSION="$p"
	check "an outsider's (${p:-unknown}) pull request without review-ok is not read, and its status waits" '[ "$review" = no ] && [ "$now" = pending ] && [ "$consume" = no ]'
done
for p in write maintain admin; do
	run "${outsider[@]}" LABELER_PERMISSION="$p"
	check "review-ok from someone with $p access gets an outsider reviewed once, and the status still waits for a person" '[ "$review" = yes ] && [ "$consume" = yes ] && [ "$posted" = pending ]'
done
for p in "" read triage; do
	run "${outsider[@]}" LABELER_PERMISSION="$p"
	check "review-ok from someone with ${p:-unknown} access is taken off and the model reads nothing" '[ "$review" = no ] && [ "$consume" = yes ] && [ "$now" = pending ]'
done
run "${outsider[@]}" LABEL_AFTER_HEAD=false
check "review-ok added before the outsider pushed this revision is taken off and the model reads nothing" '[ "$review" = no ] && [ "$consume" = yes ] && [ "$now" = pending ]'
run "${outsider[@]}" EVENT=pull_request_review
check "an approval's run that replaced the label's queued run still reads the outsider's pull request" '[ "$review" = yes ] && [ "$consume" = yes ]'
run "${outsider[@]}" WRITER_APPROVED=true
check "an outsider's pull request a writer approved turns success once reviewed" '[ "$review" = yes ] && [ "$posted" = success ]'
run FORK=true AUTHOR_PERMISSION=read EVENT=pull_request_review WRITER_APPROVED=true
check "a writer's approval turns an outsider's status success without a model call" '[ "$review" = no ] && [ "$now" = success ]'
run FORK=true AUTHOR_PERMISSION=read EVENT=pull_request_review
check "a review that is not a writer's approval leaves an outsider waiting" '[ "$review" = no ] && [ "$now" = pending ]'
run "${outsider[@]}" HEAD_MATCHES=false
check "a run for an older revision leaves the label and the status alone" '[ "$review" = no ] && [ "$consume" = no ] && [ "$now" = none ]'
run HEAD_MATCHES=false
check "a stale run on a branch leaves the newer revision's run to decide" '[ "$review" = no ] && [ "$consume" = no ] && [ "$now" = none ]'
run "${outsider[@]}" DRAFT=true
check "a draft is not read" '[ "$review" = no ] && [ "$consume" = no ]'

[ "$failures" = 0 ] || { echo "$failures check(s) failed"; exit 1; }
echo "all checks passed"
