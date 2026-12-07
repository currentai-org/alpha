#!/usr/bin/env bash
# release.yml's gate: may a release be tagged? Only when the newest finished run of the cross-conversation
# isolation check (no-replay-develop.yml, titled "Isolation check on develop") passed within the last 7 days.
# A failed run means a leak, or a check that never ran; either way nothing shows isolation holds.
# Prints ok=true or ok=false for $GITHUB_OUTPUT, and the reason on stderr; always exits 0, so the release
# pull request still updates while tagging waits.
# Reads the runs from the API with GH_TOKEN (actions: read), or from RUNS_JSON (a file) in its test.
#   GITHUB_REPOSITORY=<owner/repo> [NOW=<epoch seconds>] .github/scripts/isolation-fresh.sh
set -uo pipefail
title="Isolation check on develop"
if [ -n "${RUNS_JSON:-}" ]; then
	runs=$(cat "$RUNS_JSON")
else
	runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/no-replay-develop.yml/runs?status=completed&per_page=100") || {
		echo "::warning title=release held::could not list the isolation runs" >&2
		echo ok=false
		exit 0
	}
fi
latest=$(jq -c --arg t "$title" '[.workflow_runs[] | select(.display_title == $t)] | sort_by(.created_at) | last // empty' <<< "$runs")
if [ -z "$latest" ]; then
	echo "::warning title=release held::no finished \"$title\" run yet; dispatch no-replay-develop.yml with grep @on-demand" >&2
	echo ok=false
	exit 0
fi
conclusion=$(jq -r .conclusion <<< "$latest")
created=$(jq -r .created_at <<< "$latest")
url=$(jq -r .html_url <<< "$latest")
age=$(((${NOW:-$(date +%s)} - $(date -d "$created" +%s)) / 86400))
if [ "$conclusion" != success ]; then
	echo "::warning title=release held::the newest isolation check ($created) ended $conclusion: $url" >&2
	echo ok=false
elif [ "$age" -ge 7 ]; then
	echo "::warning title=release held::the newest isolation check is $age days old ($created): $url" >&2
	echo ok=false
else
	echo "isolation check passed $age day(s) ago: $url" >&2
	echo ok=true
fi
