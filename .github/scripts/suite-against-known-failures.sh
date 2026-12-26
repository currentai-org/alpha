#!/usr/bin/env bash
# Compares a Playwright list-reporter log with the scenarios known to fail, and fails when they differ:
# a scenario off the list failed, one on it passed (take it off), or the suite did not finish.
#   suite-against-known-failures.sh <suite.log> <known-failures.txt>
set -euo pipefail
export LC_ALL=C
LOG=$1 KNOWN=$2

# The scenarios marked $1 in the log, as "file › title": no counter, line number or duration.
marked() {
	sed -nE "s/\x1b\[[0-9;]*m//g; s/^ *$1 +[0-9]+ \[[a-z]+\] › (.*) \([0-9.]+(ms|s|m|h)\) *$/\1/p" "$LOG" |
		sed -E 's/:[0-9]+:[0-9]+ ›/ ›/' | sort -u
}
said_failed=$(sed -nE 's/^ +([0-9]+) failed.*/\1/p' "$LOG" | tail -n 1)
said_failed=${said_failed:-0}
known=$(grep -vE '^(#|$)' "$KNOWN" | sort -u)
failed=$(marked ✘ | grep -c . || true)
new=$(comm -23 <(marked ✘) <(echo "$known"))
fixed=$(comm -12 <(marked ✓) <(echo "$known"))

bad=0
if ! grep -qE '^ +[0-9]+ passed' "$LOG" || grep -qE 'Timed out waiting .* for the (entire )?test (run|suite)' "$LOG"; then
	echo "::error::the suite did not finish, so nothing says the rest still passes"
	bad=1
fi
if [ "$failed" != "$said_failed" ]; then
	echo "::error::Playwright counts $said_failed failed and this script found $failed: the log's format changed"
	bad=1
fi
if [ -n "$new" ]; then
	echo "::error::$(wc -l <<<"$new") scenario(s) failed that are not on the known list"
	echo "$new"
	bad=1
fi
if [ -n "$fixed" ]; then
	echo "::error::$(wc -l <<<"$fixed") scenario(s) on the known list passed: take them off $KNOWN"
	echo "$fixed"
	bad=1
fi
exit "$bad"
