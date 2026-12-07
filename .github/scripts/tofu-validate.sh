#!/usr/bin/env bash
# Does every OpenTofu root in this repo still validate? A root that no longer does (a reference left
# dangling after a resource is deleted, a variable renamed in one file only) is otherwise first found by
# whoever applies it, in the account. For each directory holding a *.tf with a `terraform {` block (so a
# new root is covered without editing this), runs `tofu init -backend=false` and `tofu validate`. No
# cloud credentials and no state: only the providers' download from the registry. A root with a
# committed lock file is initialised against it read-only, so a provider the lock doesn't name fails too.
#
#   .github/scripts/tofu-validate.sh [DIR...]     (default: every root, found with git grep)
# Exit 0 when every root validates, 1 when any fails, 2 when there is no root to check.
set -uo pipefail
if [ "$#" -gt 0 ]; then
	roots=("$@")
else
	mapfile -t roots < <(git grep -lE '^[[:space:]]*terraform[[:space:]]*\{' -- '*.tf' | xargs -r -n1 dirname | sort -u)
fi
[ "${#roots[@]}" -gt 0 ] || { echo "no OpenTofu root found"; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# One provider cache for every root, so the AWS provider downloads once.
export TF_PLUGIN_CACHE_DIR=${TF_PLUGIN_CACHE_DIR:-$work/plugins}
mkdir -p "$TF_PLUGIN_CACHE_DIR"
# Validation needs no cloud account; keep any the runner has out of it.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE

failed=0
for dir in "${roots[@]}"; do
	# Each root's .terraform goes to its own data dir outside the checkout.
	data="$work/data/${dir//\//_}"
	# A root with a committed lock file is held to it. One without (a module) gets a lock file written by
	# init, which is removed after so the checkout is left as it was.
	lock=() made_lock=""
	if [ -f "$dir/.terraform.lock.hcl" ]; then lock=(-lockfile=readonly); else made_lock="$dir/.terraform.lock.hcl"; fi
	# init downloads providers, so a registry hiccup gets two more tries; validate is offline and gets one.
	inited=""
	for try in 1 2 3; do
		out=$(TF_DATA_DIR="$data" tofu -chdir="$dir" init -backend=false -input=false -no-color "${lock[@]}" 2>&1) && { inited=1; break; }
		[ "$try" = 3 ] || sleep $((try * 10))
	done
	if [ -n "$inited" ] &&
		out=$(TF_DATA_DIR="$data" tofu -chdir="$dir" validate -no-color 2>&1); then
		echo "ok   $dir"
	else
		echo "FAIL $dir"
		echo "     ${out//$'\n'/$'\n'     }"
		failed=1
	fi
	[ -z "$made_lock" ] || rm -f "$made_lock"
done
[ "$failed" = 0 ] || { echo "a root above does not validate: fix it before anyone applies it"; exit 1; }
echo "every root validates (${#roots[@]})"
