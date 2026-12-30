#!/usr/bin/env bash
# Checks isolation-fresh.sh lets a release tag only after a green isolation check under 7 days old, from
# run lists shaped like the API's. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
bad=0
now=$(date -d 2026-12-14T12:00:00Z +%s)

# runs <name> <title|conclusion|created[|branch]> ...
runs() {
	name=$1
	shift
	printf '%s\n' "$@" | jq -R 'split("|") | {display_title: .[0], conclusion: .[1], created_at: .[2], head_branch: (.[3] // "main"), html_url: "https://example.test/run"}' |
		jq -s '{workflow_runs: .}' > "$dir/$name.json"
}
expect() { # name want
	got=$(RUNS_JSON="$dir/$1.json" NOW=$now .github/scripts/isolation-fresh.sh 2> /dev/null)
	if [ "$got" = "ok=$2" ]; then echo "ok   $1"; else
		echo "FAIL $1: $got, want ok=$2"
		bad=1
	fi
}

I="Isolation check on a self-host install"
N="No-replay scenarios on develop"
runs fresh-green "$I|success|2026-12-10T06:17:00Z" "$N|failure|2026-12-13T05:41:00Z"
expect fresh-green true
runs stale-green "$I|success|2026-12-06T06:17:00Z"
expect stale-green false
runs newest-red "$I|success|2026-12-08T06:17:00Z" "$I|failure|2026-12-12T06:17:00Z"
expect newest-red false
runs red-then-green "$I|failure|2026-12-08T06:17:00Z" "$I|success|2026-12-12T06:17:00Z"
expect red-then-green true
runs none "$N|success|2026-12-13T05:41:00Z"
expect none false
P="Isolation alert proof (prove_red)"
runs proof-after-green "$I|success|2026-12-10T06:17:00Z" "$P|failure|2026-12-13T09:00:00Z"
expect proof-after-green true

runs cancelled-after-green "$I|success|2026-12-10T06:17:00Z" "$I|cancelled|2026-12-13T09:00:00Z"
expect cancelled-after-green true
runs green-on-a-branch "$I|success|2026-12-13T06:17:00Z|some-branch"
expect green-on-a-branch false
runs green-on-a-branch-after-red "$I|failure|2026-12-12T06:17:00Z" "$I|success|2026-12-13T06:17:00Z|some-branch"
expect green-on-a-branch-after-red false
runs hosted-green "Isolation check on develop|success|2026-12-13T06:17:00Z"
expect hosted-green false

exit $bad
