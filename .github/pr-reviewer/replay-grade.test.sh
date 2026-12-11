#!/usr/bin/env bash
# replay-grade.sh's flagged() reads PR-Agent's review table: each case below is a review the replay must count the
# way its name says.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=SCRIPTDIR/replay-grade.sh
. "$here/replay-grade.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail=0

check() {
	local name=$1 want=$2 got
	got=$(flagged "$work/$name")
	if [ "$got" = "$want" ]; then
		echo "ok   $name: $got"
	else
		echo "FAIL $name: want $want, got $got"
		fail=1
	fi
}

cat >"$work/focus-area" <<'EOF'
<tr><td>🔒&nbsp;<strong>No security concerns identified</strong></td></tr>
<tr><td>⚡&nbsp;<strong>Recommended focus areas for review</strong><br><br>
EOF
check focus-area yes

cat >"$work/security-only" <<'EOF'
<tr><td>🔒&nbsp;<strong>Security concerns</strong><br><br>
<strong>Sensitive information exposure:</strong> the webhook URL is logged.</td></tr>
<tr><td>⚡&nbsp;<strong>No major issues detected</strong></td></tr>
EOF
check security-only yes

cat >"$work/clean" <<'EOF'
<tr><td>🔒&nbsp;<strong>No security concerns identified</strong></td></tr>
<tr><td>⚡&nbsp;<strong>No major issues detected</strong></td></tr>
EOF
check clean no

: >"$work/empty"
check empty unknown
check missing unknown

cat >"$work/unfinished" <<'EOF'
## PR Reviewer Guide 🔍
EOF
check unfinished unknown

exit "$fail"
