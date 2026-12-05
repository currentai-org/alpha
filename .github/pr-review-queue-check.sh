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

# The queue writes each pull request as a new squash commit, which GitHub may not yet map back to its pull
# request, so the batch's pull requests are read three ways and joined: the commit's pull requests, the
# "(#N)" a squash commit's subject ends with, and the pr-N in the queue branch's name (HEAD_REF, which arrives as refs/heads/…). Only those
# still open, as every pull request in a batch is, count.
candidates=$(
	gh api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA" --paginate --jq '.commits[] | "\(.sha) \(.commit.message | split("\n")[0])"' |
		while read -r sha subject; do
			gh api "repos/$REPO/commits/$sha/pulls" --jq '.[].number'
			sed -nE 's/.*\(#([0-9]+)\)$/\1/p' <<< "$subject"
			sleep 1
		done
	sed -nE 's#^(refs/heads/)?gh-readonly-queue/[^/]+/pr-([0-9]+)-.*#\2#p' <<< "${HEAD_REF:-}"
)
prs=""
while read -r pr; do
	[ -n "$pr" ] || continue
	[ "$(gh api "repos/$REPO/pulls/$pr" --jq .state)" = open ] && prs="$prs $pr"
	sleep 1
done <<< "$(sort -un <<< "$candidates")"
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
