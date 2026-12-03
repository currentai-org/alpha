#!/usr/bin/env bash
# secrets-out-of-state.py goes red for each way a secret reaches OpenTofu state, and for an apply that drops or
# narrows a statement of a role's inline policy, and green for the ways that avoid both, on plan fixtures that OpenTofu 1.13 and the AWS provider wrote (testdata/secrets-out-of-state/, the values in
# them fake). With tofu on PATH it then checks Currentbot's root itself, through `tofu show -json -config`, which
# needs no credentials. No AWS access.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
check=$here/secrets-out-of-state.py
fx=$here/testdata/secrets-out-of-state
fails=0

# expect EXIT MODE FIXTURE WHAT
expect() {
	local want=$1 mode=$2 f=$3 what=$4 got=0 out
	out=$(python3 "$check" "$mode" "$fx/$f" 2>&1) || got=$?
	if [ "$got" = "$want" ]; then echo "PASS $what (exit $got)"
	else echo "FAIL $what: exit $got, want $want"; fails=$((fails + 1)); fi
	printf '%s\n' "$out" | sed 's/^/     /'
}

expect 1 plan plan-leaky.json "a SecureString parameter with value set from a non-ephemeral variable"
expect 1 plan plan-stale.json "an adopted parameter whose old value stays in state"
expect 0 plan plan-clean.json "secrets through value_wo from an ephemeral variable"
expect 0 plan plan-migration.json "an apply that first writes through value_wo clears the old value"
expect 1 plan plan-policy-drops-statement.json "an apply that drops a statement added to the host policy by hand"
expect 1 plan plan-policy-narrows-statement.json "an apply that narrows a host policy statement (its condition changes)"
expect 0 plan plan-policy-keeps-statements.json "an apply that keeps every grant, in other statements and wider"
expect 1 plan plan-split-before-revoke.json "split-shared-host.sh adopt before revoke: dev's /currentbot/ reads would go"
expect 0 plan plan-split-after-revoke.json "split-shared-host.sh adopt after revoke: the module's statement covers the hand-made one"
expect 1 config config-value-unset.json "the root as it was: SecureString parameters holding a value"

if command -v tofu >/dev/null; then
	root=$(git -C "$here" rev-parse --show-toplevel)/deploy/aws/currentbot
	data=$(mktemp -d)
	trap 'rm -rf "$data"' EXIT
	TF_DATA_DIR=$data tofu -chdir="$root" init -backend=false -input=false >/dev/null
	got=0
	out=$(TF_DATA_DIR=$data tofu -chdir="$root" show -json -config | python3 "$check" config 2>&1) || got=$?
	if [ "$got" = 0 ]; then echo "PASS Currentbot's root puts no secret in state"
	else echo "FAIL Currentbot's root: exit $got"; fails=$((fails + 1)); fi
	printf '%s\n' "$out" | sed 's/^/     /'
else
	echo "SKIP Currentbot's root: tofu is not on PATH"
fi

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
