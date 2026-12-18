#!/usr/bin/env bash
# release.yml's gate: may a release be tagged? Only when the newest finished run of the cross-conversation
# isolation check (no-replay-develop.yml, titled "Isolation check on develop") passed within the last 7 days.
# A failed run means a leak, or a check that never ran; either way nothing shows isolation holds. A cancelled
# or skipped run checked nothing either way, so the gate reads past it to the run before.
# Prints ok=true or ok=false for $GITHUB_OUTPUT, and the reason, naming the run it read, on stderr and in
# the step summary. Always exits 0, so the release pull request still updates while tagging waits.
# Reads the runs from the API with GH_TOKEN (actions: read), or from RUNS_JSON (a file) in its test.
#   GITHUB_REPOSITORY=<owner/repo> [NOW=<epoch seconds>] .github/scripts/isolation-fresh.sh
set -uo pipefail
# say <message>: the reason, on stderr as an annotation and in the step summary, naming the run it read.
say() {
	echo "$1" >&2
	echo "${1#::warning title=release held::}" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}
title="Isolation check on develop"
if [ -n "${RUNS_JSON:-}" ]; then
	runs=$(cat "$RUNS_JSON")
else
	# An isolation check is dispatched with grep @on-demand (it ran on a weekly schedule until that stopped). The workflow also
	# runs after every develop deploy, so the newest 100 runs of every kind can hold no isolation check at all.
	api="repos/$GITHUB_REPOSITORY/actions/workflows/no-replay-develop.yml/runs?status=completed&per_page=100"
	runs=$({ gh api "$api&event=workflow_dispatch" && gh api "$api&event=schedule"; } | jq -s '{workflow_runs: map(.workflow_runs[])}') || {
		say "::warning title=release held::could not list the isolation runs"
		echo ok=false
		exit 0
	}
fi
latest=$(jq -c --arg t "$title" '[.workflow_runs[] | select(.display_title == $t and .conclusion != "cancelled" and .conclusion != "skipped")] | sort_by(.created_at) | last // empty' <<< "$runs")
if [ -z "$latest" ]; then
	say "::warning title=release held::no finished \"$title\" run yet; dispatch no-replay-develop.yml with grep @on-demand"
	echo ok=false
	exit 0
fi
conclusion=$(jq -r .conclusion <<< "$latest")
created=$(jq -r .created_at <<< "$latest")
url=$(jq -r .html_url <<< "$latest")
age=$(((${NOW:-$(date +%s)} - $(date -d "$created" +%s)) / 86400))
if [ "$conclusion" != success ]; then
	say "::warning title=release held::the newest isolation check ($created) ended $conclusion: $url"
	echo ok=false
elif [ "$age" -ge 7 ]; then
	say "::warning title=release held::the newest isolation check is $age days old ($created): $url"
	echo ok=false
else
	say "isolation check passed $age day(s) ago: $url"
	echo ok=true
fi
