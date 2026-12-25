#!/usr/bin/env bash
# A release tag deploys and publishes only code main's self-host walks have passed. A version-bump pull
# request skips those walks (version-only.sh), so the tag is checked here instead: main's newest finished
# selfhost.yml push run must be green, and it must have walked the tagged commit itself or one that differs
# from it only by the version. Run with the full history checked out.
#   TAG_SHA=<sha> GITHUB_REPOSITORY=<owner/repo> [RUNS_JSON=<file>] .github/scripts/main-walked.sh
# RUNS_JSON stands in for the API's list of runs in the test. Exits 1 naming the run to fix and how.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=${GITHUB_REPOSITORY:?}
tag=${TAG_SHA:?}
then_rerun=""
[ -n "${GITHUB_RUN_ID:-}" ] && then_rerun=", then rerun this workflow: \`gh run rerun $GITHUB_RUN_ID -R $repo\`"
wait_for="wait for selfhost.yml's push run on the tagged commit (\`gh run list -R $repo --workflow selfhost.yml --commit $tag\`)$then_rerun"
refuse() {
	echo "::error title=tag waits for main's self-host walk::$1"
	exit 1
}
if [ -n "${RUNS_JSON:-}" ]; then runs=$(cat "$RUNS_JSON"); else
	runs=$(gh api "repos/$repo/actions/workflows/selfhost.yml/runs?branch=main&event=push&status=completed&per_page=30") ||
		refuse "could not list selfhost.yml's runs on main"
fi
run=$(jq -c '[.workflow_runs[] | select(.conclusion != "cancelled" and .conclusion != "skipped")][0] // empty' <<< "$runs")
[ -n "$run" ] || refuse "main has no finished selfhost.yml push run to stand on; $wait_for."
id=$(jq -r .id <<< "$run")
sha=$(jq -r .head_sha <<< "$run")
verdict=$(jq -r .conclusion <<< "$run")
url=$(jq -r .html_url <<< "$run")
if [ "$verdict" != success ]; then
	refuse "main's newest self-host run, on ${sha:0:12}, ended $verdict: $url. Rerun its failed jobs with \`gh run rerun $id --failed -R $repo\`$then_rerun."
fi
if [ "$sha" = "$tag" ]; then
	echo "main's self-host run $url walked the tagged commit and passed"
	exit 0
fi
git merge-base --is-ancestor "$sha" "$tag" 2> /dev/null ||
	refuse "main's newest green self-host run ($url) walked ${sha:0:12}, which is not behind the tag's ${tag:0:12}; $wait_for."
if [ "$("$here/version-only.sh" "$sha" "$tag" 2> /dev/null)" = version_only=true ]; then
	echo "main's self-host run $url walked ${sha:0:12}, and the tag only moves the version from there"
	exit 0
fi
refuse "the tag's ${tag:0:12} has changes main's newest green self-host run (${sha:0:12}, $url) never walked; $wait_for."
