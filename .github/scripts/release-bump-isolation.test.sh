#!/usr/bin/env bash
# Checks release-bump-isolation.sh holds a version bump until a green isolation check under 7 days old, and
# never holds a pull request that leaves the version alone. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
bad=0
now=$(date -d 2026-12-14T12:00:00Z +%s)
version=$(jq -r '."."' .release-please-manifest.json)
I="Isolation check on a self-host install"
printf '%s\n' "$I|success|2026-12-10T06:17:00Z" | jq -R 'split("|") | {display_title: .[0], conclusion: .[1], created_at: .[2], head_branch: (.[3] // "main"), html_url: "https://example.test/run"}' | jq -s '{workflow_runs: .}' > "$dir/green.json"
printf '%s\n' "$I|failure|2026-12-12T06:17:00Z" | jq -R 'split("|") | {display_title: .[0], conclusion: .[1], created_at: .[2], head_branch: (.[3] // "main"), html_url: "https://example.test/run"}' | jq -s '{workflow_runs: .}' > "$dir/leak.json"
printf '%s\n' "$I|success|2026-12-01T06:17:00Z" | jq -R 'split("|") | {display_title: .[0], conclusion: .[1], created_at: .[2], head_branch: (.[3] // "main"), html_url: "https://example.test/run"}' | jq -s '{workflow_runs: .}' > "$dir/stale.json"

expect() { # name base-version runs want-exit
	BASE_VERSION=$2 RUNS_JSON="$dir/$3.json" NOW=$now .github/scripts/release-bump-isolation.sh > /dev/null 2>&1
	got=$?
	if [ "$got" = "$4" ]; then echo "ok   $1"; else
		echo "FAIL $1: exit $got, want $4"
		bad=1
	fi
}

expect "no bump passes even after a leak" "$version" leak 0
expect "a bump after a green check under 7 days passes" "0.0.0-older" green 0
expect "a bump after a leak fails" "0.0.0-older" leak 1
expect "a bump after a check 13 days old fails" "0.0.0-older" stale 1
expect "a bump whose base version could not be read is held like a bump" "" leak 1

exit $bad
