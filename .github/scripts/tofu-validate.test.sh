#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # the check strings expand later, where they run, and read rc
# Checks tofu-validate.sh on two roots it builds itself: one that validates and one whose output names a
# resource no file declares. Neither needs a provider, so this runs with no network. Run by
# tofu-validate.yml before it validates the real roots.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/good" "$dir/broken"
printf 'terraform {\n  required_version = "~> 1.13"\n}\n\nvariable "name" {\n  type = string\n}\n\noutput "name" {\n  value = var.name\n}\n' > "$dir/good/main.tf"
printf 'terraform {\n  required_version = "~> 1.13"\n}\n\noutput "bucket" {\n  value = aws_s3_bucket.gone.id\n}\n' > "$dir/broken/main.tf"

failures=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; failures=$((failures + 1)); fi; }

"$here/tofu-validate.sh" "$dir/good" > "$dir/log" 2>&1; rc=$?
check "a root that validates passes, exit 0" '[ "$rc" = 0 ] && grep -q "^ok   $dir/good$" "$dir/log"'
"$here/tofu-validate.sh" "$dir/good" "$dir/broken" > "$dir/log" 2>&1; rc=$?
check "a root with a dangling reference fails, exit 1" '[ "$rc" = 1 ] && grep -q "^FAIL $dir/broken$" "$dir/log"'
check "the failure says what is undeclared" 'grep -q "aws_s3_bucket.gone" "$dir/log"'
check "the good root beside it still reads ok" 'grep -q "^ok   $dir/good$" "$dir/log"'
check "no .terraform is left in a root" '[ ! -e "$dir/good/.terraform" ] && [ ! -e "$dir/broken/.terraform" ]'
check "a root with no committed lock file is left without one" '[ ! -e "$dir/good/.terraform.lock.hcl" ] && [ ! -e "$dir/broken/.terraform.lock.hcl" ]'
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; cat "$dir/log"; exit 1; }
echo "all cases pass"
