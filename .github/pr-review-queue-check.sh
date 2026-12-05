#!/usr/bin/env bash
# pr-review.yml's merge queue step. A batch may hold several pull requests, so its diff matches no single
# review: instead each pull request in the batch must carry a Code review check run that completed green on
# its current head. A head pushed after its last review, or one whose review was skipped, fails the batch.
# As on the pull request, a failure is a warning unless PR_REVIEW_ENFORCE is true.
# Env: GH_TOKEN, REPO, BASE_SHA, HEAD_SHA, ENFORCE.
set -euo pipefail

level=warning
[ "${ENFORCE:-}" = true ] && level=error
fail() {
	echo "::$level::$1"
	[ "$level" = error ] && exit 1
	exit 0
}

prs=$(gh api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA" --paginate --jq '.commits[].sha' | while read -r sha; do
	gh api "repos/$REPO/commits/$sha/pulls" --jq '.[] | select(.state == "open") | .number'
	sleep 1
done | sort -u)
[ -n "$prs" ] || fail "No open pull request found in this batch, so no review could be matched to it."

unreviewed=()
for pr in $prs; do
	head=$(gh api "repos/$REPO/pulls/$pr" --jq .head.sha)
	sleep 1
	# The newest Code review run that ran on that exact head. A skipped run is no review, and it does not
	# hide an earlier one: adding any other label starts a run the job skips.
	verdict=$(gh api "repos/$REPO/commits/$head/check-runs?check_name=Code%20review&filter=all" \
		--jq '[.check_runs[] | select(.status == "completed" and .conclusion != "skipped")] | sort_by(.completed_at) | last | .conclusion // "none"')
	sleep 1
	echo "#$pr at ${head:0:12}: Code review $verdict"
	[ "$verdict" = success ] || unreviewed+=("#$pr (${head:0:12}: $verdict)")
done

if [ "${#unreviewed[@]}" -gt 0 ]; then
	list=$(printf '%s, ' "${unreviewed[@]}")
	fail "Code review did not finish green on the current head of ${list%, }. Push again or add the review label to review that head."
fi
echo "Every pull request in this batch was reviewed at its current head."
