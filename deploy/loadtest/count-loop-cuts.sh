#!/usr/bin/env bash
# Counts the turns the repetition guard cut since a time, from the web logs. A capacity climb's answers
# must stream whole, so any cut means the climb measured shorter answers than its fixture holds.
# Usage (from deploy/): count-loop-cuts.sh <since, RFC 3339>
set -euo pipefail
since=${1:?since}
n=$(docker compose logs --no-color --since "$since" web 2>&1 | grep -c '\[loop-cut\]' || true)
echo "repetition guard cut $n turns during the climb"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "Repetition guard (\`[loop-cut]\`) cut **$n** turns during the climb." >> "$GITHUB_STEP_SUMMARY"
if [ "$n" != 0 ]; then echo "::warning::the repetition guard cut $n turns, so this climb's answers were shorter than its fixture"; fi
