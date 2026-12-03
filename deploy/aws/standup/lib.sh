# shellcheck shell=bash
# Shared by the step scripts (docs/aws-org-standup.md). Sourced, never run.
#
# Every step plans first and shows the plan. It applies only that saved plan, and only once someone says yes: at a
# terminal it asks; anywhere else it applies only with APPLY=1. The plan file can hold secrets in the clear (OpenTofu
# says to treat saved plans as sensitive), so it lives in a private temporary directory that is deleted however the
# script ends. PLAN_JSON=<path> also writes `tofu show -json` of each plan there, for a policy lint or a count check.
set -euo pipefail
export AWS_PAGER=""  # at a terminal the AWS CLI otherwise pages its output through less and waits for a key

REGION=${REGION:-eu-central-1}
# shellcheck disable=SC2034 # used by the step scripts that source this
REPO_ROOT=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
export TF=tofu # agent and backup deploy scripts read it; the lock files are OpenTofu's

aws_() { aws --region "$REGION" "$@"; }

# epoch_of TIME: an ISO 8601 time, as the AWS CLI prints one, in seconds since the epoch; 0 when it is not one. Python
# rather than `date -d`, which only GNU date has.
epoch_of() {
	python3 -c 'import datetime, sys; print(int(datetime.datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00")).timestamp()))' \
		"$1" 2>/dev/null || echo 0
}

# The roots pin OpenTofu ~> 1.13. Terraform reads the same files but resolves providers from another registry, so
# the committed lock files do not match it; refuse it here rather than mid-init.
need_tofu() {
	local v
	command -v tofu >/dev/null || { echo "OpenTofu (tofu) is not installed; see docs/aws-org-standup.md, Before you start" >&2; exit 2; }
	v=$(tofu version -json | python3 -c 'import json,sys; print(json.load(sys.stdin)["terraform_version"])')
	case "$v" in
	1.13.*) ;;
	*) echo "OpenTofu $v found; these roots need 1.13.x" >&2; exit 2 ;;
	esac
}
# A script that runs no OpenTofu (currentbot/release.sh) sets NO_TOFU=1 before sourcing this.
[ "${NO_TOFU:-}" = 1 ] || need_tofu

# private_dir: sets _PLAN_DIR to a private directory, made on first use and removed when the script exits. Made late
# on purpose: bash 3.2 (a Mac's stock bash) exits 0 from a failed "${X:?}" check once an EXIT trap is set, so the
# scripts' input checks run before it is.
_PLAN_DIR=""
private_dir() {
	[ -z "$_PLAN_DIR" ] || return 0
	_PLAN_DIR=$(mktemp -d)
	chmod 700 "$_PLAN_DIR"
	trap 'rm -rf "$_PLAN_DIR"' EXIT
}

# init_root DIR [WORKSPACE]: init DIR against the state bucket and select (or create) the workspace.
init_root() {
	cd "$1"
	# -reconfigure: one clone serves both accounts, and each has its own state bucket.
	tofu init -input=false -reconfigure -backend-config=bucket="$STATE_BUCKET" -backend-config=region="$REGION" >/dev/null
	[ -z "${2:-}" ] || tofu workspace select -or-create "$2" >/dev/null
}

# plan_apply NAME [tofu plan args]: plan in the current root, show it, and apply it once approved. Sets CHANGED=1 when
# the plan had changes, 0 when it had none.
plan_apply() {
	local name=$1 plan rc
	shift
	private_dir
	plan=$_PLAN_DIR/$name.tfplan
	set +e
	tofu plan -input=false -detailed-exitcode -out="$plan" "$@"
	rc=$?
	set -e
	case $rc in
	0)
		CHANGED=0
		echo "No changes."
		return 0
		;;
	2)
		# shellcheck disable=SC2034 # read by the step scripts
		CHANGED=1
		;;
	*) exit $rc ;;
	esac
	[ -z "${PLAN_JSON:-}" ] || tofu show -json "$plan" > "$PLAN_JSON"
	# CHECK_SECRETS=1: refuse a plan that would put a secret in state, or drop or narrow a statement of a role's inline
	# policy (secrets-out-of-state.py, which prints names only).
	if [ "${CHECK_SECRETS:-}" = 1 ]; then
		tofu show -json "$plan" | python3 "$REPO_ROOT/deploy/aws/standup/secrets-out-of-state.py" plan ||
			{ echo "not applied: this plan would put a secret in state" >&2; exit 1; }
	fi
	if [ "${APPLY:-}" != 1 ]; then
		if [ -t 0 ]; then
			read -r -p "Apply this plan? Type yes to apply: " answer
			[ "$answer" = yes ] || { echo "not applied; nothing changed"; exit 1; }
		else
			echo "planned only; nothing changed. Re-run with APPLY=1 to apply a plan like this one." >&2
			exit 3
		fi
	fi
	tofu apply -input=false "$plan"
	rm -f "$plan"
}
