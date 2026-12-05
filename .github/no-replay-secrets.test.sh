#!/usr/bin/env bash
# Checks no-replay-secrets.sh: all four present passes with the base URL, and any one missing fails
# naming it. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
failures=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', wanted '$3'"; failures=$((failures + 1)); fi; }
run() { env -i PATH="$PATH" "$@" .github/no-replay-secrets.sh 2>&1; }

out=$(run HAS_DB=true HAS_AUTH=true HAS_TOKEN=true DEVELOP_HOST=develop.example.org); rc=$?
check "all four set: ready with the base URL" "$rc:$out" "0:base_url=https://develop.example.org
ready=true"
out=$(run HAS_DB=false HAS_AUTH=true HAS_TOKEN=true DEVELOP_HOST=develop.example.org); rc=$?
check "no database secret fails naming it" "$rc:$(grep -c 'ALPHA_DEVELOP_DATABASE_URL\.' <<<"$out")" "1:1"
out=$(run HAS_DB=true HAS_AUTH=true HAS_TOKEN=false DEVELOP_HOST=develop.example.org); rc=$?
check "no bypass token fails naming it" "$rc:$(grep -c 'ALPHA_DEVELOP_E2E_OTP_BYPASS_TOKEN\.' <<<"$out")" "1:1"
out=$(run HAS_DB=true HAS_AUTH=true HAS_TOKEN=true); rc=$?
check "no host fails naming the variable" "$rc:$(grep -c 'DEVELOP_HOST (variable)\.' <<<"$out")" "1:1"
out=$(run); rc=$?
check "nothing set fails naming all four" "$rc:$(grep -o 'ALPHA_DEVELOP_[A-Z_]*\|DEVELOP_HOST (variable)' <<<"$out" | sort -u | wc -l | tr -d ' ')" "1:4"
out=$(run HAS_DB=true HAS_AUTH=true HAS_TOKEN=true DEVELOP_HOST=develop.example.org);
check "a ready run prints no error" "$(grep -c '::error::' <<<"$out")" "0"

[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
