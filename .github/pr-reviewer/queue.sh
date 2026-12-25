#!/usr/bin/env bash
# The open-model review's answer in the merge queue: green when every pull request in the batch has a passing
# "Open-model review" status on its head. It makes no model call, and pr-review-open-model.yml, which sets that
# status, already decided what passes. Tested by queue.test.sh next to it.
# Env: GH_TOKEN, REPO, BASE_SHA, HEAD_SHA, HEAD_REF.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

prs=$("$here/../merge-queue-prs.sh")
if [ -z "$prs" ]; then
	echo "::error title=Open-model review::no open pull request found in this batch, so no review could be matched to it"
	exit 1
fi

bad=()
for pr in $prs; do
	head=$(gh api "repos/$REPO/pulls/$pr" --jq .head.sha)
	sleep "${GH_PAUSE:-1}"
	# Newest first. Anyone with write access can set a status, so only the one a workflow set counts.
	state=$(gh api "repos/$REPO/commits/$head/statuses?per_page=100" \
		--jq '[.[] | select(.context == "Open-model review" and .creator.login == "github-actions[bot]")][0].state // "none"')
	sleep "${GH_PAUSE:-1}"
	echo "#$pr at ${head:0:12}: $state"
	if [ "$state" != success ]; then bad+=("#$pr (${head:0:12}: $state)"); fi
done

if [ "${#bad[@]}" -gt 0 ]; then
	list=$(printf '%s, ' "${bad[@]}")
	echo "::error title=Open-model review::no passing review on the head of ${list%, }. Queue it again once that pull request's Open-model review status is green."
	exit 1
fi
echo "Every pull request in this batch has a passing open-model review."
