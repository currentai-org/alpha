#!/usr/bin/env bash
# Checks deploy-compose-image.sh against the live registry. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
failures=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', wanted '$3'"; failures=$((failures + 1)); fi; }
out=$(PINNED=0.3.0-preview.6 VERSION=0.3.0-preview.6 .github/deploy-compose-image.sh 2>/dev/null); rc=$?
check "a published pin runs as pinned" "$rc:$out" "0:"
out=$(PINNED=9.9.9-preview.1 VERSION=9.9.9-preview.1 .github/deploy-compose-image.sh 2>/dev/null); rc=$?
check "the release being cut runs the newest published image" "$rc:$(grep -cE '^ALPHA_IMAGE=ghcr\.io/currentai-org/alpha:[0-9]' <<<"$out")" "0:1"
out=$(PINNED=9.9.9-preview.1 VERSION=0.3.0-preview.6 .github/deploy-compose-image.sh 2>/dev/null); rc=$?
check "an unpublished pin that is not the release fails" "$rc" "1"
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
