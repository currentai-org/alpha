#!/usr/bin/env bash
# migrations.yml in the merge queue: drops each squawk finding whose migration came from a pull request
# labelled migration-contract, and prints the rest. A merge_group event carries no labels, and a queue entry
# can hold up to three pull requests, so each finding is traced to the pull request that added its file: the
# "(#N)" the queue's squash commit ends with, else that commit's pull request on GitHub, else the pr-N the
# queue branch names.
#   .github/migrations-contract-filter.sh < findings   # one "file:line rule: message" a line
# Env: BASE_SHA (the queue's base), HEAD_REF (refs/heads/gh-readonly-queue/main/pr-N-…), REPO, GH_TOKEN.
# Run from the checkout of the queue entry. Tested by .github/migrations-contract-filter.test.sh.
set -euo pipefail
queue_pr=$(sed -nE 's#^(refs/heads/)?gh-readonly-queue/[^/]+/pr-([0-9]+)-.*#\2#p' <<< "${HEAD_REF:-}")
declare -A label_of
while IFS= read -r finding; do
	[ -n "$finding" ] || continue
	file=${finding%%:*}
	sha=$(git log --diff-filter=A --format=%H "$BASE_SHA..HEAD" -- "$file" | tail -n 1)
	pr=""
	if [ -n "$sha" ]; then
		pr=$(git log -1 --format=%s "$sha" | sed -nE 's/.*\(#([0-9]+)\)$/\1/p')
		[ -n "$pr" ] || pr=$(gh api "repos/$REPO/commits/$sha/pulls" --jq '.[0].number // empty' 2> /dev/null || true)
	fi
	[ -n "$pr" ] || pr=$queue_pr
	if [ -n "$pr" ] && [ -z "${label_of[$pr]+x}" ]; then
		label_of[$pr]=$(gh api "repos/$REPO/pulls/$pr" --jq '[.labels[].name] | index("migration-contract") != null' 2> /dev/null || echo false)
	fi
	if [ -n "$pr" ] && [ "${label_of[$pr]}" = true ]; then
		echo "::notice title=contract migration::$file is from #$pr, labelled migration-contract, so it passes: $finding" >&2
	else
		echo "$finding"
	fi
done
