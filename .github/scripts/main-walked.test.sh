#!/usr/bin/env bash
# Checks main-walked.sh lets a tag through only on main's newest green self-host walk of the same code.
# Run by ci.yml's workflow-lint job.
set -uo pipefail
script="$(cd "$(dirname "$0")" && pwd)/main-walked.sh"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir" || exit 1
git init -q && git config user.email t@example.test && git config user.name t
printf '{\n  ".": "1.2.0-preview.9"\n}\n' > .release-please-manifest.json
printf 'image: app:1.2.0-preview.9\nreplicas: 1\n' > compose.yaml
git add -A && git commit -qm walked && walked=$(git rev-parse HEAD)
sed -i 's/preview\.9/preview.10/' .release-please-manifest.json compose.yaml && git commit -qam bump && bump=$(git rev-parse HEAD)
sed -i 's/replicas: 1/replicas: 2/' compose.yaml && git commit -qam code && code=$(git rev-parse HEAD)
runs() { # one run per argument, newest first: sha:conclusion
	local r
	for r in "$@"; do
		jq -n --arg s "${r%%:*}" --arg c "${r##*:}" '{id: 7, head_sha: $s, conclusion: $c, html_url: "https://example.test/run/7"}'
	done | jq -s '{workflow_runs: .}' > "$dir/runs.json"
}
bad=0
expect() { # name tag-sha want-exit
	TAG_SHA=$2 GITHUB_REPOSITORY=o/r RUNS_JSON="$dir/runs.json" "$script" > "$dir/out" 2>&1
	got=$?
	if [ "$got" = "$3" ]; then echo "ok   $1"; else
		echo "FAIL $1: exit $got, want $3"
		cat "$dir/out"
		bad=1
	fi
}
runs "$walked:success"
expect "a bump over main's newest green walk passes" "$bump" 0
expect "a tag on the walked commit itself passes" "$walked" 0
expect "a tag with code the walk never saw is refused" "$code" 1
runs "$walked:failure"
expect "a tag over a red walk is refused" "$bump" 1
if grep -q 'rerun 7 --failed -R o/r' "$dir/out"; then echo "ok   the refusal names the rerun command"; else
	echo "FAIL the refusal does not name the rerun command"
	bad=1
fi
runs "$bump:cancelled" "$walked:success"
expect "a cancelled run is passed over for the green one before it" "$bump" 0
runs "$code:success"
expect "a walk ahead of the tag is refused" "$bump" 1
runs
expect "no finished run is refused" "$bump" 1
exit $bad
