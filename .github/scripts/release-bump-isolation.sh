#!/usr/bin/env bash
# ci.yml's gate on a version bump: a pull request that changes the version in .release-please-manifest.json
# is the one whose merge gets tagged, so it may merge only while the newest cross-conversation isolation
# check passed within the last 7 days (.github/scripts/isolation-fresh.sh decides that). Any other pull
# request passes at once. release.yml applies the same rule to a release-please tag.
# Fails naming the isolation run it read, and how to get a fresh one.
#   BASE_VERSION=<version on the base> GITHUB_REPOSITORY=<owner/repo> .github/scripts/release-bump-isolation.sh
# BASE_VERSION is read by the workflow from the base commit; the head's version is read from the checkout.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
head_version=$(jq -r '."."' .release-please-manifest.json)
if [ "${BASE_VERSION:-}" = "$head_version" ]; then
	echo "not a version bump ($head_version on both sides)"
	exit 0
fi
echo "a version bump: ${BASE_VERSION:-unknown} to $head_version"
verdict=$(.github/scripts/isolation-fresh.sh)
if [ "$verdict" = ok=true ]; then
	exit 0
fi
echo "::error title=release waits for isolation::merge this bump after a green isolation check under 7 days old: dispatch no-replay-develop.yml with grep @on-demand, then re-run this check"
exit 1
