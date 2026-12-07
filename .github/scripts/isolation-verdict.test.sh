#!/usr/bin/env bash
# Checks isolation-verdict.mjs fails a leak, a missing report and a path that never ran, warns on a recall
# miss, and passes a clean run, from Playwright reports shaped like the spec's. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
bad=0

# report <name> <isolation annotation text>: a Playwright JSON report with the annotation on the test's result.
report() {
	jq -n --arg d "$2" '{suites: [{specs: [{tests: [{results: [{annotations: [{type: "isolation", description: $d}]}]}]}]}]}' > "$dir/$1.json"
}
body() { # text files leaks recall listing download longtask
	printf '%s\n' \
		"text conversations: $1, sandbox conversations: $2, long tasks: 2" \
		"text, leaks: $1/$1 conversations with none" \
		"text, recall: $4/$1 named their own reference on turn 2 (a recall-miss is not a leak)" \
		"sandbox, leaks: $2/$2 conversations with none" \
		"text, own marker seen: turn 1 answer $1/$1, turn 2 answer $4/$1, stored conversation $1/$1" \
		"sandbox, own file seen: listing hash $5/$2, file saved $2/$2, download $6/$2, long-task note $7/2" \
		"leaks: $3"
}
# expect <name> <exit> <leaks output> <text the output must hold>
expect() {
	out=$(GITHUB_OUTPUT="$dir/$1.out" GITHUB_STEP_SUMMARY=/dev/null node .github/scripts/isolation-verdict.mjs "$dir/$1.json" 2>&1)
	code=$?
	got=$(sed -n 's/^leaks=//p' "$dir/$1.out")
	if [ "$code" != "$2" ] || [ "$got" != "$3" ] || ! grep -qF -- "$4" <<< "$out"; then
		echo "FAIL $1: exit $code (want $2), leaks=$got (want $3), output lacks \"$4\""
		while IFS= read -r l; do echo "    $l"; done <<< "$out"
		bad=1
	else
		echo "ok   $1"
	fi
}

report clean "$(body 50 8 0 48 8 8 2)"
expect clean 0 0 '**Isolation:** no leak'

report leak "$(body 50 8 2 48 8 8 2)
conversation 3: turn 2 answer: marker of conversation 7
conversation 9: download from conversation 2: 200"
expect leak 1 2 '2 leak(s)'

report recall-miss "$(body 50 8 0 30 8 8 2)"
expect recall-miss 0 0 '::warning title=isolation recall::text recall on turn 2: 30/50'

report never-ran "$(body 50 8 0 48 0 8 2)"
expect never-ran 1 0 'sandbox listing: 0/8, so that check did not run'

report no-sandbox "$(body 50 0 0 48 0 0 0)"
expect no-sandbox 0 0 '**Sandbox leg skipped:**'

echo '{"suites": []}' > "$dir/no-report.json"
expect no-report 1 '' 'left no report'

printf 'not json' > "$dir/broken.json"
expect broken 1 '' 'left no report'

exit $bad
