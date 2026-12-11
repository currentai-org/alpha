#!/usr/bin/env bash
# Prints the pull requests in a merge queue batch, one number a line.
# The queue writes each pull request as a new squash commit, which GitHub may not yet map back to its pull
# request, so the batch's pull requests are read three ways and joined: the commit's pull requests, the
# "(#N)" a squash commit's subject ends with, and the pr-N in the queue branch's name (HEAD_REF, which arrives
# as refs/heads/...). Only those still open, as every pull request in a batch is, count.
# Env: GH_TOKEN, REPO, BASE_SHA, HEAD_SHA, HEAD_REF.
set -euo pipefail

candidates=$(
	gh api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA" --paginate --jq '.commits[] | "\(.sha) \(.commit.message | split("\n")[0])"' |
		while read -r sha subject; do
			gh api "repos/$REPO/commits/$sha/pulls" --jq '.[].number'
			sed -nE 's/.*\(#([0-9]+)\)$/\1/p' <<< "$subject"
			sleep "${GH_PAUSE:-1}"
		done
	sed -nE 's#^(refs/heads/)?gh-readonly-queue/[^/]+/pr-([0-9]+)-.*#\2#p' <<< "${HEAD_REF:-}"
)
while read -r pr; do
	[ -n "$pr" ] || continue
	if [ "$(gh api "repos/$REPO/pulls/$pr" --jq .state)" = open ]; then echo "$pr"; fi
	sleep "${GH_PAUSE:-1}"
done <<< "$(sort -un <<< "$candidates")"
