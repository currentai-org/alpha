#!/usr/bin/env bash
# Checks deploy-compose-image.sh against the live registry. Run by ci.yml's workflow-lint job.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
failures=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', wanted '$3'"; failures=$((failures + 1)); fi; }
run() { out=$(GITHUB_EVENT_NAME=${EVENT:-push} "$@" .github/deploy-compose-image.sh 2>"$err"); rc=$?; }
err=$(mktemp)
run env PINNED=0.3.0-preview.6 VERSION=0.3.0-preview.6 BASE_PIN=0.3.0-preview.6
check "a published pin runs as pinned" "$rc:$out" "0:"
for EVENT in pull_request merge_group; do
	run env PINNED=0.3.0-preview.6 VERSION=0.3.0-preview.6 BASE_PIN=0.3.0-preview.6
	check "a published pin still runs this commit's image on $EVENT" "$rc:$out" "0:ALPHA_IMAGE=localhost:5000/alpha:this-commit"
done
unset EVENT
run env PINNED=9.9.9-preview.1 VERSION=9.9.9-preview.1 BASE_PIN=0.3.0-preview.6
check "the release being cut runs this commit's image, with a warning" \
	"$rc:$out:$(grep -c '^::warning' "$err")" "0:ALPHA_IMAGE=localhost:5000/alpha:this-commit:1"
run env PINNED=9.9.9-preview.1 VERSION=9.9.9-preview.1 BASE_PIN=9.9.9-preview.1
check "an unpublished pin the base already had runs this commit's image, with an error" \
	"$rc:$out:$(grep -c '^::error' "$err")" "0:ALPHA_IMAGE=localhost:5000/alpha:this-commit:1"
run env PINNED=9.9.9-preview.1 VERSION=9.9.9-preview.1 BASE_PIN=
check "with no base to read, an unpublished pin is an error" \
	"$rc:$out:$(grep -c '^::error' "$err")" "0:ALPHA_IMAGE=localhost:5000/alpha:this-commit:1"
run env PINNED=9.9.9-preview.1 VERSION=0.3.0-preview.6 BASE_PIN=9.9.9-preview.1
check "an unpublished pin that is not the release fails" "$rc" "1"
run env IMAGE_NAME=alpha-datasette PINNED=9.9.9-preview.1 VERSION=9.9.9-preview.1 BASE_PIN=none
check "a newly pinned data image runs this commit's build, with a warning" \
	"$rc:$out:$(grep -c '^::warning' "$err")" "0:DATASETTE_IMAGE=localhost:5000/alpha-datasette:this-commit:1"
run env IMAGE_NAME=alpha-datasette PINNED=9.9.9-preview.1 VERSION=9.9.9-preview.1 BASE_PIN=9.9.9-preview.1
check "an unpublished data image the base already pinned is an error" \
	"$rc:$out:$(grep -c '^::error' "$err")" "0:DATASETTE_IMAGE=localhost:5000/alpha-datasette:this-commit:1"
run env IMAGE_NAME=other
check "an image it does not know fails" "$rc" "1"
rm -f "$err"
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
