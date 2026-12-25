#!/usr/bin/env bash
# Checks deploy/grype-summary.sh's gate against small Grype reports: a high or critical finding with a fixed
# version fails a release publish (--gate), wherever it sits, and a pull request (--gate-ours) only when it
# is in what the image adds. Run by ci.yml's workflow-lint job, since image.yml itself runs only on main.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

# One match: $1 artifact type, $2 severity, $3 fix state.
report() {
	jq -n --arg type "$1" --arg sev "$2" --arg state "$3" '{matches: [{
		artifact: {type: $type, name: "pkg", version: "1.0.0", locations: [{path: "/app/node_modules/pkg/package.json"}]},
		vulnerability: {id: "CVE-0000-0001", severity: $sev, fix: {state: $state, versions: (if $state == "fixed" then ["1.0.1"] else [] end)}}
	}]}'
}
failures=0
# $1 case name, $2 expected exit code, $3 report file (or a missing path), $4 gate flag.
expect() {
	local code
	deploy/grype-summary.sh "$3" test "$4" > "$dir/out" 2>&1
	code=$?
	if [ "$code" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1 (exit $code, wanted $2)"; failures=$((failures + 1)); fi
}
report npm High fixed > "$dir/npm-high-fixed.json"
report deb Critical fixed > "$dir/deb-critical-fixed.json"
report npm Critical not-fixed > "$dir/npm-critical-unfixed.json"
report npm Medium fixed > "$dir/npm-medium-fixed.json"
echo '{"matches": []}' > "$dir/clean.json"

expect "a fixable high in an npm package fails a release" 1 "$dir/npm-high-fixed.json" --gate
expect "a fixable critical in the Debian base fails a release" 1 "$dir/deb-critical-fixed.json" --gate
expect "a fixable high in an npm package fails a pull request" 1 "$dir/npm-high-fixed.json" --gate-ours
expect "a fixable critical in the Debian base passes a pull request" 0 "$dir/deb-critical-fixed.json" --gate-ours
expect "a critical with no fix upstream passes a release" 0 "$dir/npm-critical-unfixed.json" --gate
expect "a fixable medium passes a release" 0 "$dir/npm-medium-fixed.json" --gate
expect "a clean report passes a release" 0 "$dir/clean.json" --gate
expect "a missing report fails a release" 1 "$dir/no-such-report.json" --gate
expect "without a gate flag a fixable high only reports" 0 "$dir/npm-high-fixed.json" ""
export GATE_SKIP_PATH='pkg/(package|other)\.json'
expect "a fixable high found only at the skipped path passes" 0 "$dir/npm-high-fixed.json" --gate
jq '.matches[0].artifact.locations += [{path: "/app/other"}]' "$dir/npm-high-fixed.json" > "$dir/two-paths.json"
expect "a fixable high found at another path as well fails" 1 "$dir/two-paths.json" --gate
jq '.matches[0].artifact.locations = []' "$dir/npm-high-fixed.json" > "$dir/no-path.json"
expect "a fixable high with no path fails" 1 "$dir/no-path.json" --gate
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
