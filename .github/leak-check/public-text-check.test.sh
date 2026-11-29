#!/usr/bin/env bash
# public-text-check.sh goes red on a fail-level pattern and stays green without one. The pattern list
# here is made up (one invented word), so the test proves the gate without naming anything private.
#
#   .github/leak-check/public-text-check.test.sh      # needs rg with PCRE2
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf 'made-up-word\t\\bzorbleflint\\b\tfail\nmade-up-warn\t\\bquimblewort\\b\twarn\n' > "$work/patterns.tsv"
export LEAK_CHECK_PATTERNS=$work/patterns.tsv

failures=0
expect() { # expect <want-exit> <description> <text>
	local rc=0 out
	out=$(printf '%s\n' "$3" | "$here/public-text-check.sh" --label "PR body" 2>&1) || rc=$?
	if [ "$rc" -eq "$1" ]; then
		echo "ok   $2 (exit $rc)"
	else
		echo "FAIL $2: wanted exit $1, got $rc" >&2
		printf '%s\n' "$out" >&2
		failures=$((failures + 1))
	fi
	if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q 'zorbleflint\\b'; then
		echo "FAIL $2: the output quotes the pattern" >&2
		failures=$((failures + 1))
	fi
}

expect 1 "a body with the made-up word fails" "This change was reviewed by zorbleflint."
expect 0 "the same body without it passes" "This change was reviewed by a maintainer."
expect 0 "a warn-level word only warns" "Tracked as quimblewort."
expect 0 "a word that only contains the pattern passes" "zorbleflintish is not the word."

rc=0
LEAK_CHECK_PATTERNS=$work/missing.tsv "$here/public-text-check.sh" < /dev/null > /dev/null 2>&1 || rc=$?
if [ "$rc" -eq 2 ]; then echo "ok   a missing pattern file cannot pass (exit 2)"; else echo "FAIL missing pattern file: wanted exit 2, got $rc" >&2; failures=$((failures + 1)); fi

[ "$failures" -eq 0 ] || exit 1
echo "PASS public-text-check"
