#!/usr/bin/env bash
# Rehearses the AWS stand-up packet (docs/aws-org-standup.md) end to end in two empty member accounts, one per
# environment, then tears everything down and proves both accounts empty again. Each step script runs as an
# administrator would run it: a plan with no terminal (exit 3, nothing changed), the checks on that plan, the apply
# (APPLY=1), then a re-run that must print "No changes.".
#
# Per account, in order: step0-state and step0-baseline (each twice: the second run creates nothing), step 1 (the CI
# roles, trusting a throwaway GitHub environment and ref), step 2 (the E2B host) and the host checks, step 3 cert, the
# validation CNAMEs through the DNS hook, step 3 apply, the two hostname CNAMEs, then the permission checks. In the
# non-production account also: the template build, the contract suite, a real deploy, and a host replacement with its
# drift re-plan. Then steps 5 and 6 when their inputs are set. Teardown runs on every exit, in reverse, and removes
# only what the run's ledger says it made.
#
# Checks (the numbering is the packet review's): 1 empty before step 0, 2 tool versions, 3 quotas from the plan,
# 4 plan exit codes, add counts against expected-adds.tsv, zero-change re-apply and empty state after destroy,
# 5 Access Analyzer lint of every rendered policy, 6 negative trust (from a workflow run), 7 simulated permissions,
# 8 the E2B-state deny, 9 host hardening, 10 clean checkout and no plan file, 11 the backup (step 5), 12 the custodial
# rewrap and alarm (step 6), 13 empty after teardown, 14 drift after a host replacement.
#
# Inputs, all from the environment:
#   NONPROD_PROFILE, PROD_PROFILE          AWS CLI profiles of the two member accounts. Refused when either is the
#                                          organization's management account, or both name one account.
#   STATE_BUCKET_NONPROD, STATE_BUCKET_PROD          step 0's state bucket in each.
#   ADMIN_ROLE_PATTERNS_NONPROD, ADMIN_ROLE_PATTERNS_PROD   step 0's ADMIN_ROLE_PATTERNS in each.
#   ALPHA_SUBJECT                          the repository's immutable OIDC subject prefix (step 1).
#   REHEARSAL_GH_ENV, REHEARSAL_REF        a throwaway GitHub environment and ref (refs/heads/... or refs/tags/...)
#                                          the CI roles trust for this run. REHEARSAL_WORKFLOW overrides the workflow.
#   AGENT_HOST_NONPROD, GATEWAY_HOST_NONPROD, AGENT_HOST_PROD, GATEWAY_HOST_PROD   step 3's names.
#   DNS_HOOK                               an executable called as `$DNS_HOOK add|remove <name> CNAME <value>`.
#   LOG_DIR                                where the run folder goes; outside this checkout.
#   REHEARSAL_PLUGIN_CACHE                 a provider cache shared across runs; default one per run, deleted with it.
#   REGION                                 default eu-central-1.
#   SKIP_STEPS                             any of: 5 6 7 deploy contract drift (space or comma separated).
#   MIN_AVAILABLE_MB                       E2B host MemAvailable floor after boot, default 2048.
#   Variants: OIDC_PRECREATE=1 (a GitHub OIDC provider made by hand before step 1), SCP_TEST=1 (an organization whose
#     SCP requires a permissions boundary on every role: every root that takes one gets PERMISSIONS_BOUNDARY_ARN_<ACCOUNT>,
#     a throwaway allow-all policy unless given, and IAM_PATH; the SCP's deny stands in as an inline policy on this
#     run's own role, which evaluates the same way, so a root that takes no boundary fails its apply as it would there),
#     OBJECT_LOCK=1 (step 5 with object_lock_days=1: the manifest is locked, an admin's delete without the bypass is
#     refused, and the teardown deletes with --bypass-governance-retention). The packet uses governance mode only:
#     preflight refuses a compliance-mode lock or an AWS Backup vault lock in the roots it applies.
#   Optional: IDC_PROFILE, IDC_REGION and IDC_USER_NAME (the Identity Center instance's management profile, its
#     region and a user to assign: checks 7 and 8 then make throwaway permission sets, the engineer's from
#     engineer-policy.sh, and delete every one tagged purpose=rehearsal-idc at teardown),
#     SECOND_PROFILE_NONPROD/_PROD (a non-admin profile for check 8), ENGINEER_ROLE_ARN_NONPROD/_PROD (the
#     engineer's operating role for check 7), REHEARSAL_REPO (check 6; default from ALPHA_SUBJECT), REHEARSAL_DOPPLER_CONFIG (the deploy),
#     REHEARSAL_DEPLOY_REF and REHEARSAL_UNMERGED_REASON (passed to the deploy scripts' AGENT_DEPLOY_REF and
#     *_DEPLOY_UNMERGED), EMPTY_ALLOWED_ROLES (roles the empty listing does not count).
#   TEARDOWN_RUN=<run folder>: tear down a run that was killed before its own teardown could run (SIGKILL, a host
#     restart), from its ledger, with the same inputs. Nothing is applied, and the run still never counts.
#   Step 5: BACKUP_PROFILE, and STATE_BUCKET_BACKUP with ADMIN_ROLE_PATTERNS_BACKUP when it is a third account;
#     BACKUP_STACK (default rehearsal); REHEARSAL_BACKUP_DOPPLER_CONFIG and REHEARSAL_BACKUP_DOPPLER_PROJECT for its
#     deploy and check 11; BACKUP_RUN_TIMEOUT_MIN (default 120).
#   Step 6: VERCEL_TEAM, CUSTODIAL_VERCEL_PROJECTS (an HCL list, '["<project>"]'); it runs in both workload accounts,
#     or only in KEYS_PROFILE's (with STATE_BUCKET_KEYS and ADMIN_ROLE_PATTERNS_KEYS when that is a further account);
#     CUSTODIAL_STACK (default rehearsal).
#
# Output: $LOG_DIR/<UTC time>/ holds run.log (everything printed), steps/<account>-<step>.log per command,
# summary.tsv (check, account, result, value) and ledger.tsv (what the run made). Plan and state JSON, which hold
# secrets in the clear, stay in the run's private tmp/ and are deleted with it.
#
# Exit codes: 0 every check passed and none was skipped (the only run that counts toward two clean runs); 4 every
# check that ran passed but some were skipped (run.log's verdict line names them); 1 a check failed (the run stops at the first FAIL,
# still tears down and lists); 2 an input or precondition was refused before anything was made; 3 the teardown or
# the final empty listing failed, so resources may remain: read the listing in run.log.
set -euo pipefail

STANDUP=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(git -C "$STANDUP" rev-parse --show-toplevel)
E2B_ROOT=$REPO_ROOT/agent-service/deploy/aws/e2b
CI_ROOT=$E2B_ROOT/ci-role
AGENT_ROOT=$REPO_ROOT/agent-service/deploy/aws/agent
BACKUP_ROOT=$REPO_ROOT/storage-backup/deploy/aws
KMS_ROOT=$REPO_ROOT/custodial-kms/deploy/aws
TEMPLATE_DIR=$REPO_ROOT/agent-service/deploy/e2b-template
export REGION=${REGION:-eu-central-1}
MIN_AVAILABLE_MB=${MIN_AVAILABLE_MB:-2048}
SKIP_STEPS=" $(printf '%s' "${SKIP_STEPS:-}" | tr ',' ' ') "

# shellcheck source=deploy/aws/standup/rehearse-lib.sh
. "$STANDUP/rehearse-lib.sh"
# shellcheck source=deploy/aws/standup/empty-account.sh
. "$STANDUP/empty-account.sh"

declare -A A_PROFILE=() A_ACCT=() A_BUCKET=() A_PATTERNS=() A_STACK=() A_AGENT=() A_GATEWAY=() A_PART=() HOME_OF=()
# ROOTS_LEFT[label]: the roots whose destroy left resources in state, so step 9 keeps that account's state bucket.
declare -A ROOTS_LEFT=()
ACCOUNTS=()
STARTED=0 FAILED=0 IN_TEARDOWN=0 TEARDOWN_FAILED=0 LISTING_FAILED=0
RUN=

refuse() { echo "refused: $*" >&2; exit 2; }
skipped() { [[ "$SKIP_STEPS" == *" $1 "* ]]; }
upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }
# The step scripts print "No changes." on its own line, but tofu can leave a colour reset unterminated
# before it, so the line is matched with colour codes stripped.
said_no_changes() { sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -qx 'No changes.'; }

# use_account LABEL: point the AWS CLI and the step scripts at that account.
use_account() {
	local l=$1
	export AWS_PROFILE=${A_PROFILE[$l]} STATE_BUCKET=${A_BUCKET[$l]} ADMIN_ROLE_PATTERNS=${A_PATTERNS[$l]:-}
	if [ -n "${A_STACK[$l]:-}" ]; then
		export STACK=${A_STACK[$l]} AGENT_HOST=${A_AGENT[$l]} GATEWAY_HOST=${A_GATEWAY[$l]}
	else
		unset STACK AGENT_HOST GATEWAY_HOST
	fi
}

# caller_role_arn: the role behind the current credentials (an assumed-role session resolves to its role).
caller_role_arn() {
	local arn name
	arn=$(aws sts get-caller-identity --query Arn --output text)
	case "$arn" in
	*:assumed-role/*)
		name=${arn#*:assumed-role/}
		aws iam get-role --role-name "${name%%/*}" --query Role.Arn --output text
		;;
	*) echo "$arn" ;;
	esac
}

# account_of PROFILE: the account id, refusing the organization's management account.
account_of() {
	local p=$1 acct mgmt
	acct=$(AWS_PROFILE=$p aws sts get-caller-identity --query Account --output text) || refuse "profile $p has no working credentials"
	mgmt=$(AWS_PROFILE=$p aws organizations describe-organization --query Organization.MasterAccountId --output text 2>/dev/null || echo none)
	[ "$mgmt" != "$acct" ] || refuse "profile $p is the organization's management account; rehearse in member accounts"
	echo "$acct"
}

# add_account LABEL PROFILE BUCKET PATTERNS [STACK AGENT GATEWAY]
add_account() {
	local l=$1
	A_PROFILE[$l]=$2 A_BUCKET[$l]=$3 A_PATTERNS[$l]=$4 A_STACK[$l]=${5:-} A_AGENT[$l]=${6:-} A_GATEWAY[$l]=${7:-}
	A_ACCT[$l]=$(account_of "$2")
	A_PART[$l]=$(AWS_PROFILE=$2 aws sts get-caller-identity --query Arn --output text | cut -d: -f2)
	ACCOUNTS+=("$l")
	HOME_OF[$l]=$l
}

# place LABEL PROFILE: steps 5 and 6 run in whichever account their profile names. A known account is reused;
# another becomes a context of its own, with step 0 and a teardown.
place() {
	local l=$1 p=$2 acct k u
	acct=$(account_of "$p")
	for k in "${ACCOUNTS[@]}"; do
		if [ "${A_ACCT[$k]}" = "$acct" ]; then HOME_OF[$l]=$k; return 0; fi
	done
	u=$(upper "$l")
	local bucket_var=STATE_BUCKET_$u patterns_var=ADMIN_ROLE_PATTERNS_$u
	[ -n "${!bucket_var:-}" ] && [ -n "${!patterns_var:-}" ] || refuse "$l is a further account: set $bucket_var and $patterns_var"
	add_account "$l" "$p" "${!bucket_var}" "${!patterns_var}"
}

# --- Preflight ---------------------------------------------------------------------------------------------------------

preflight() {
	local v missing=() logdir
	for v in NONPROD_PROFILE PROD_PROFILE STATE_BUCKET_NONPROD STATE_BUCKET_PROD ADMIN_ROLE_PATTERNS_NONPROD \
		ADMIN_ROLE_PATTERNS_PROD ALPHA_SUBJECT REHEARSAL_GH_ENV REHEARSAL_REF AGENT_HOST_NONPROD GATEWAY_HOST_NONPROD \
		AGENT_HOST_PROD GATEWAY_HOST_PROD DNS_HOOK LOG_DIR; do
		[ -n "${!v:-}" ] || missing+=("$v")
	done
	[ ${#missing[@]} = 0 ] || refuse "set ${missing[*]} (the header lists every input)"
	[ -x "$DNS_HOOK" ] || refuse "DNS_HOOK $DNS_HOOK is not an executable"
	case "$REHEARSAL_REF" in refs/heads/* | refs/tags/*) ;; *) refuse "REHEARSAL_REF is refs/heads/<branch> or refs/tags/<tag>" ;; esac
	mkdir -p "$LOG_DIR"
	logdir=$(cd "$LOG_DIR" && pwd -P)
	case "$logdir/" in "$(cd "$REPO_ROOT" && pwd -P)/"*) refuse "LOG_DIR is inside the checkout; check 10 needs the checkout clean" ;; esac
	[ -z "$(git -C "$REPO_ROOT" status --porcelain)" ] || refuse "the checkout has changes; check 10 needs it clean at the start"
	no_compliance_lock

	if [ -n "${TEARDOWN_RUN:-}" ]; then
		[ -s "$TEARDOWN_RUN/ledger.tsv" ] && [ -f "$TEARDOWN_RUN/dot-terraform-before" ] ||
			refuse "TEARDOWN_RUN $TEARDOWN_RUN holds no ledger.tsv and dot-terraform-before"
		RUN=$(cd "$TEARDOWN_RUN" && pwd -P)
	else
		RUN=$logdir/$(date -u +%Y%m%dT%H%M%SZ)
	fi
	# Provider binaries go in one cache per run unless REHEARSAL_PLUGIN_CACHE names a shared one, which a run never
	# deletes. The lock files' checksums decide what is used either way, so sharing changes nothing that gets applied.
	PLUGIN_CACHE=${REHEARSAL_PLUGIN_CACHE:-$RUN/plugin-cache}
	mkdir -p "$RUN/steps" "$RUN/tmp/plans" "$PLUGIN_CACHE" "$RUN/tfdata"
	chmod 700 "$RUN" "$RUN/tmp"
	exec > >(tee -a "$RUN/run.log") 2>&1
	# Each provider listens on a Unix socket in its temporary directory, and Linux caps a socket path at 107 bytes. A run
	# folder deep in a home directory passes that, and the provider then fails its handshake ("Unrecognized remote
	# plugin message"), so the sockets get a short directory of their own.
	PLUGIN_SOCKETS=$(mktemp -d "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/rehearse.XXXXXX")
	[ "${#PLUGIN_SOCKETS}" -le 80 ] || refuse "no short directory for the providers' sockets: $PLUGIN_SOCKETS is ${#PLUGIN_SOCKETS} bytes"
	export TMPDIR=$RUN/tmp TF_PLUGIN_CACHE_DIR=$PLUGIN_CACHE TF=tofu TF_IN_AUTOMATION=1 PLUGIN_UNIX_SOCKET_DIR=$PLUGIN_SOCKETS
	SUMMARY=$RUN/summary.tsv
	PYHELP=$TMPDIR/rehearse.py
	write_pyhelper
	if [ -z "${TEARDOWN_RUN:-}" ]; then
		printf 'check\taccount\tresult\tvalue\n' > "$SUMMARY"
		: > "$RUN/ledger.tsv"
		find "$REPO_ROOT" -path "$REPO_ROOT/.git" -prune -o -type d -name .terraform -print > "$RUN/dot-terraform-before"
	fi
	say "run folder $RUN"

	# The provider downloads, plans and temporary files all land here. A teardown reuses the run's own downloads.
	local free_kb
	free_kb=$(df -Pk "$RUN" | awk 'NR == 2 {print $4}')
	[ -n "${TEARDOWN_RUN:-}" ] || [ "$free_kb" -ge $((8 * 1024 * 1024)) ] ||
		refuse "$((free_kb / 1024 / 1024)) GB free on the filesystem holding $RUN; 8 GB needed for the provider cache and plans"

	check_tools

	add_account nonprod "$NONPROD_PROFILE" "$STATE_BUCKET_NONPROD" "$ADMIN_ROLE_PATTERNS_NONPROD" develop \
		"$AGENT_HOST_NONPROD" "$GATEWAY_HOST_NONPROD"
	add_account prod "$PROD_PROFILE" "$STATE_BUCKET_PROD" "$ADMIN_ROLE_PATTERNS_PROD" production \
		"$AGENT_HOST_PROD" "$GATEWAY_HOST_PROD"
	[ "${A_ACCT[nonprod]}" != "${A_ACCT[prod]}" ] || refuse "NONPROD_PROFILE and PROD_PROFILE name the same account"
	if [ -n "${BACKUP_PROFILE:-}" ] && ! skipped 5; then place backup "$BACKUP_PROFILE"; fi
	if [ -n "${KEYS_PROFILE:-}" ] && ! skipped 6; then place keys "$KEYS_PROFILE"; fi
	check_doppler_keys
	local l
	for l in "${ACCOUNTS[@]}"; do echo "account $l: ${A_ACCT[$l]}"; done
}

# no_compliance_lock: the packet locks backups in governance mode only, which an admin can override. Compliance mode
# and a Backup vault lock cannot be undone by anyone, the account's root included, so a run refuses to start while any
# root it applies, or this directory, names one. The pattern is assembled so this file does not match itself.
no_compliance_lock() {
	local c=COMPLI v=_lock hits
	c+=ANCE v="backup_vault$v|[Bb]ackup-?[Vv]ault-?[Ll]ock"
	hits=$(grep -rnE --include='*.tf' --include='*.tftpl' --include='*.sh' --include='*.json' --include='*.py' \
		-e "[\"'= ]$c([\"' ]|\$)" -e "$v" \
		"$STANDUP" "$E2B_ROOT" "$AGENT_ROOT" "$BACKUP_ROOT" "$KMS_ROOT" 2>/dev/null) || true
	[ -z "$hits" ] || refuse "the packet uses governance-mode locks only; these lines name $c mode or a Backup vault lock:
$hits"
}

# Check 2: the tools and their versions.
check_tools() {
	local t v
	v=$(tofu version -json 2>/dev/null | python3 -c 'import json, sys; print(json.load(sys.stdin)["terraform_version"])' || echo none)
	case "$v" in 1.13.*) record 2 - PASS "tofu $v" ;; *) record 2 - FAIL "tofu $v; the roots need 1.13.x" ;; esac
	[ "$TF" = tofu ] && record 2 - PASS "TF=$TF exported for the deploy scripts"
	v=$(aws --version 2>&1) || record 2 - FAIL "aws CLI missing"
	case "$v" in aws-cli/2.*) record 2 - PASS "$v" ;; *) record 2 - FAIL "$v; AWS CLI v2 needed" ;; esac
	v=$(session-manager-plugin --version 2>&1) || record 2 - FAIL "session-manager-plugin missing (the packet's Before you start)"
	record 2 - PASS "session-manager-plugin $v"
	local -a need=(python3 git dig)
	skipped 6 || need+=(gh)
	[ -z "${REHEARSAL_DOPPLER_CONFIG:-}${REHEARSAL_BACKUP_DOPPLER_CONFIG:-}" ] || need+=(doppler)
	[ -z "${REHEARSAL_BACKUP_DOPPLER_CONFIG:-}" ] || need+=(node)
	for t in "${need[@]}"; do
		command -v "$t" >/dev/null || record 2 - FAIL "$t is not installed"
	done
	record 2 - PASS "present: ${need[*]}"
}

# Check 2, the deploy's keys: every key the agent and gateway env renders require for each account's stack is in
# REHEARSAL_DOPPLER_CONFIG, read with render_env.py's own stack_keys, so a gap stops the run here instead of at the
# deploy after the applies. The E2B key is left out: deploy.sh reads it from the stack's own parameter (with_e2b_key).
check_doppler_keys() {
	[ -n "${REHEARSAL_DOPPLER_CONFIG:-}" ] && ! skipped deploy || return 0
	local l have missing
	have=$(doppler secrets --project agent-service --config "$REHEARSAL_DOPPLER_CONFIG" --only-names --json |
		python3 -c 'import json, sys; print(" ".join(json.load(sys.stdin)))') ||
		{ record 2 - FAIL "cannot list the keys in agent-service/$REHEARSAL_DOPPLER_CONFIG"; return 0; }
	for l in "${ACCOUNTS[@]}"; do
		[ -n "${A_STACK[$l]:-}" ] || continue
		# The deploy's own render, run on the config's key names with a stand-in value for each, so every
		# refusal it would make on a missing key or a toml placeholder no secret replaces shows here first.
		missing=$(HAVE="$have" python3 - "$AGENT_ROOT" "${A_STACK[$l]}" <<'PY'
import os, sys, tomllib
sys.path.insert(0, sys.argv[1])
from render_env import TOML, render, stack_keys
secrets = {n: "set-in-doppler" for n in os.environ["HAVE"].split() + ["E2B_API_KEY"]}
deploy = {"stack": sys.argv[2], "gateway_private": "x", "gateway_url": "x", "e2b_api_url": "x", "e2b_sandbox_url": "x"}
out = []
for role in ("agent", "gateway"):
    names, optional = stack_keys(role, sys.argv[2])
    try:
        render(role, tomllib.loads(TOML[role].read_text()).get("env", {}), secrets, names, optional, deploy)
    except SystemExit as stop:
        out.append(f"{role}: {stop}")
print("; ".join(out))
PY
		) || { record 2 "$l" FAIL "could not run the ${A_STACK[$l]} stack's env render"; continue; }
		if [ -n "$missing" ]; then
			record 2 "$l" FAIL "agent-service/$REHEARSAL_DOPPLER_CONFIG would stop the ${A_STACK[$l]} deploy: $missing"
		else
			record 2 "$l" PASS "agent-service/$REHEARSAL_DOPPLER_CONFIG renders both roles for the ${A_STACK[$l]} deploy"
		fi
	done
}

# Check 1 and 13: the empty-account listing.
check_empty() {
	local l=$1 phase=$2 owned=$RUN/owned-$1.txt check
	check=$([ "$phase" = before ] && echo 1 || echo 13)
	use_account "$l"
	awk -F'\t' -v l="$l" '$2 == l && $1 == "created-guardduty" {print "guardduty", $3}
		$2 == l && $1 == "created-analyzer" {print "analyzer", $3}
		$2 == l && $1 == "created-monitor" {print "monitor", $3}' "$RUN/ledger.tsv" > "$owned"
	say "empty-account listing, $l, $phase"
	if empty_listing "$phase" "$owned" > "$RUN/steps/$l-empty-$phase.log" 2>&1; then
		sed 's/^/   /' "$RUN/steps/$l-empty-$phase.log"
		record "$check" "$l" PASS "every listed type counts 0 ($RUN/steps/$l-empty-$phase.log)"
	else
		sed 's/^/   /' "$RUN/steps/$l-empty-$phase.log"
		[ "$phase" = before ] || LISTING_FAILED=1
		record "$check" "$l" FAIL "not empty ($RUN/steps/$l-empty-$phase.log)"
	fi
}

# --- Steps --------------------------------------------------------------------------------------------------------------

# variant STEP: the manifest variant this run's flags make for STEP.
variant() {
	local -a v=()
	case "$1" in
	step1)
		[ "${OIDC_PRECREATE:-}" != 1 ] || v+=(oidc-precreate)
		[ "${SCP_TEST:-}" != 1 ] || v+=(scp)
		;;
	step3-* | step6) [ "${SCP_TEST:-}" != 1 ] || v+=(scp) ;;
	step5)
		[ "${SCP_TEST:-}" != 1 ] || v+=(scp)
		[ "${OBJECT_LOCK:-}" != 1 ] || v+=(object-lock)
		;;
	esac
	if [ ${#v[@]} = 0 ]; then echo default; else (IFS=+; echo "${v[*]}"); fi
}

# scp_args LABEL ROOT: sets SCP_ARGS to the boundary and path variables ROOT takes, under SCP_TEST=1.
scp_args() {
	SCP_ARGS=()
	[ "${SCP_TEST:-}" = 1 ] || return 0
	local b
	b=PERMISSIONS_BOUNDARY_ARN_$(upper "$1")
	! root_takes "$2" permissions_boundary_arn || SCP_ARGS+=(-var "permissions_boundary_arn=${!b}")
	! root_takes "$2" iam_path || SCP_ARGS+=(-var "iam_path=${IAM_PATH:-/}")
}

# check_boundary LABEL STEP ROOT PLAN: under SCP_TEST=1, every role the plan creates carries the boundary and path.
check_boundary() {
	[ "${SCP_TEST:-}" = 1 ] || return 0
	local l=$1 step=$2 root=$3 plan=$4 b off
	b=PERMISSIONS_BOUNDARY_ARN_$(upper "$l")
	if ! root_takes "$root" permissions_boundary_arn; then
		echo "NOTE  $step: ${root#"$REPO_ROOT"/} takes no permissions_boundary_arn; an SCP that requires one refuses its roles"
		record scp "$l" NOTE "$step: root takes no boundary variable"
		return 0
	fi
	off=$(py boundary "$plan" "${!b}" "${IAM_PATH:-/}")
	if [ -z "$off" ]; then record scp "$l" PASS "$step: every planned role has the boundary and path"
	else record scp "$l" FAIL "$step: $off"; fi
}

# tofu_step LABEL STEP ROOTKEY ROOT WS QUOTA STACK -- CMD...: the three passes of one step (plan only, apply, re-run)
# with checks 3, 4, 5 and 10 between them. QUOTA is quota or noquota.
tofu_step() {
	local l=$1 step=$2 key=$3 root=$4 ws=$5 quota=$6 stack=$7 name plan state data
	shift 8
	name=$l-$step plan=$TMPDIR/plans/$l-$step.json data=$(tfdata "$l" "$key")
	UNKNOWN_FILE=$TMPDIR/plans/$name.unknown
	ledger root "$l" "$key" "$ws"
	say "$step in $l ($stack)"

	run_logged "$name-1-plan" env -u APPLY PLAN_JSON="$plan" TF_DATA_DIR="$data" "$@"
	if [ "$RC" = 3 ] && [ -s "$plan" ]; then
		record 4-plan "$l" PASS "$step: planned only, exit 3"
	else
		show_tail
		record 4-plan "$l" FAIL "$step: exit $RC, want 3 with a plan"
	fi
	check_clean "$l" "$step plan"
	check_adds "$l" "$step" "$stack" "$(variant "$step")" "$plan"
	lint_policies "$l" "$step plan" "$plan" plan
	[ "$quota" != quota ] || check_quotas "$l" "$step" "$plan"
	check_boundary "$l" "$step" "$root" "$plan"
	rm -f "$plan"

	run_logged "$name-2-apply" env -u PLAN_JSON APPLY=1 TF_DATA_DIR="$data" "$@"
	[ "$RC" = 0 ] || { show_tail; record 4-apply "$l" FAIL "$step: apply exit $RC"; }
	record 4-apply "$l" PASS "$step: applied"
	check_clean "$l" "$step apply"
	if [ -s "$UNKNOWN_FILE" ]; then
		local -a addrs=()
		mapfile -t addrs < "$UNKNOWN_FILE"
		state=$TMPDIR/plans/$name.state.json
		TF_WORKSPACE=$ws tf "$l" "$key" "$root" show -json > "$state"
		lint_policies "$l" "$step state (policies unknown at plan)" "$state" state "${addrs[@]}"
		rm -f "$state"
	fi

	# With no terminal and no APPLY, exit 0 means the plan had no changes (CHANGED=0); any change would exit 3.
	run_logged "$name-3-rerun" env -u APPLY -u PLAN_JSON TF_DATA_DIR="$data" "$@"
	if [ "$RC" = 0 ] && said_no_changes "$LOG"; then
		record 4-replan "$l" PASS "$step: re-run exit 0, No changes."
	else
		show_tail
		record 4-replan "$l" FAIL "$step: re-run exit $RC, want 0 and No changes."
	fi
	check_clean "$l" "$step re-run"
}

# step0 LABEL: both step 0 scripts twice. The first run's "created" lines go in the ledger; the second creates nothing.
step0() {
	local l=$1 s thing id extra
	use_account "$l"
	# A trail bucket name per run: the last run's teardown deleted the canonical one, and S3 holds a deleted name
	# for hours. The ledger records the name, so the teardown deletes this one.
	export TRAIL_BUCKET_SUFFIX
	TRAIL_BUCKET_SUFFIX=r$(basename "$RUN" | tr '[:upper:]' '[:lower:]')
	for s in state baseline; do
		run_logged "$l-step0-$s-1" bash "$STANDUP/step0-$s.sh"
		[ "$RC" = 0 ] || { show_tail; record 0 "$l" FAIL "step0-$s exit $RC"; }
		while read -r _ thing id extra; do
			case "$s:$thing" in
			state:bucket) ledger created-state-bucket "$l" "$id" ;;
			state:key) ledger created-state-key "$l" "$(aws --region "$REGION" kms describe-key --key-id "$id" \
				--query KeyMetadata.KeyId --output text)" "$id" ;;
			state:role) echo "   $id is service-linked: left on purpose by the teardown" ;;
			baseline:bucket) ledger created-trail-bucket "$l" "$id" ;;
			baseline:trail) ledger created-trail "$l" "$id" ;;
			baseline:guardduty) ledger created-guardduty "$l" "$(aws --region "$REGION" guardduty list-detectors \
				--query 'DetectorIds[0]' --output text)" ;;
			baseline:access-analyzer) ledger created-analyzer "$l" "$id" ;;
			baseline:cost-anomaly-monitor) ledger created-monitor "$l" "$(aws --region us-east-1 ce get-anomaly-monitors \
				--query 'AnomalyMonitors[0].MonitorArn' --output text)" ;;
			*) echo "   unrecognised: created $thing $id $extra" ;;
			esac
		done < <(grep '^created ' "$LOG" || true)
		record 0 "$l" PASS "step0-$s: $(grep -c '^created ' "$LOG" || true) created, $(grep -c '^skip ' "$LOG" || true) skipped"
		run_logged "$l-step0-$s-2" bash "$STANDUP/step0-$s.sh"
		if [ "$RC" = 0 ] && ! grep -q '^created ' "$LOG"; then
			record 0-rerun "$l" PASS "step0-$s: second run created nothing"
		else
			show_tail
			record 0-rerun "$l" FAIL "step0-$s: second run exit $RC or created something"
		fi
		check_clean "$l" "step0-$s"
	done
}

# alpha_var: step 1's trust for this run, a throwaway environment and ref standing in for every stack's.
alpha_var() {
	printf 'alpha={subject_prefix="%s",environment="%s",refs=["%s"]%s}' "$ALPHA_SUBJECT" "$REHEARSAL_GH_ENV" \
		"$REHEARSAL_REF" "${REHEARSAL_WORKFLOW:+,workflow=\"$REHEARSAL_WORKFLOW\"}"
}

step1() {
	local l=$1 stack=${A_STACK[$1]}
	use_account "$l"
	if [ "${OIDC_PRECREATE:-}" = 1 ]; then
		local arn
		arn=$(aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
			--client-id-list sts.amazonaws.com --query OpenIDConnectProviderArn --output text)
		ledger created-oidc "$l" "$arn"
		record oidc "$l" PASS "pre-created the GitHub OIDC provider by hand"
	fi
	scp_args "$l" "$CI_ROOT"
	tofu_step "$l" step1 ci-role "$CI_ROOT" default noquota "$stack" -- \
		bash "$STANDUP/step1-ci-roles.sh" -var "$(alpha_var)" "${SCP_ARGS[@]}"
}

# Check 10's forced failure: a step that fails at plan must still leave no plan file and a clean checkout.
forced_failure() {
	local l=$1
	use_account "$l"
	run_logged "$l-step1-forced-failure" env -u APPLY PLAN_JSON="$TMPDIR/plans/forced.json" \
		TF_DATA_DIR="$(tfdata "$l" ci-role)" bash "$STANDUP/step1-ci-roles.sh" -var "$(alpha_var)" \
		-var rehearsal_undeclared_variable=1
	case "$RC" in
	0 | 3) record 10 "$l" FAIL "the forced failure exited $RC; a bogus -var should fail the plan" ;;
	*) record 10 "$l" PASS "forced failure exited $RC as expected" ;;
	esac
	rm -f "$TMPDIR/plans/forced.json"
	check_clean "$l" "the forced failure"
}

step2() {
	local l=$1 stack=${A_STACK[$1]}
	use_account "$l"
	tofu_step "$l" step2 e2b "$E2B_ROOT" "$(e2b_ws "$stack")" quota "$stack" -- bash "$STANDUP/step2-e2b-host.sh"
}

# host_checks LABEL: check 9's association and firewall, and the memory headroom, on the E2B host over Run Command.
host_checks() {
	local l=$1 name id aid st script out units f u
	use_account "$l"
	name=$(e2b_name "${A_STACK[$l]}")
	id=$(asg_instance "$name")
	[ -n "$id" ] && [ "$id" != None ] || record 9 "$l" FAIL "no InService instance in group $name"
	# The association is named as host-config.tf names it: the stack name plus -host-config.
	aid=$(aws --region "$REGION" ssm list-associations --association-filter-list key=Name,value="$name-host-config" \
		--query 'Associations[0].AssociationId' --output text)
	st=$(aws --region "$REGION" ssm describe-association-executions --association-id "$aid" \
		--query 'AssociationExecutions[0].Status' --output text 2>&1 || true)
	if [ "$st" = Success ]; then record 9-assoc "$l" PASS "$name-host-config newest run Success"
	else record 9-assoc "$l" FAIL "$name-host-config newest run $st"; fi

	units=""
	for f in $(oom_dropins); do units="$units $(basename "$(dirname "$f")" .d)"; done
	script=$TMPDIR/host-check.sh out=$RUN/steps/$l-host-check.out
	cat > "$script" <<-SH
		awk '/^(MemTotal|MemAvailable|HugePages_Total|Hugepagesize):/ {print \$1 \$2}' /proc/meminfo
		for u in $units; do echo "unit_\$u=\$(systemctl is-active "\$u")"; done
		if du=\$(journalctl --disk-usage 2>&1); then echo "journal_disk_usage=\$du"; else echo "journal_disk_usage=unreadable"; fi
		for f in $(oom_dropins | tr '\n' ' '); do
			if grep -q '^OOMScoreAdjust=' "\$f" 2>/dev/null; then echo "dropin_ok=\$f"; else echo "dropin_missing=\$f"; fi
		done
		echo "imds_rules=\$(iptables -S $(imds_chain) 2>/dev/null | grep -c '^-A ')"
	SH
	say "host checks on $id"
	ssm_run "$id" "$script" "$out" || record 9 "$l" FAIL "the host check did not run on $id ($out)"
	sed 's/^/   /' "$out"

	kb() { sed -n "s/^$1:\([0-9]*\).*/\1/p" "$out"; }
	local total avail hp hps
	total=$(kb MemTotal) avail=$(kb MemAvailable) hp=$(kb HugePages_Total) hps=$(kb Hugepagesize)
	local val="MemTotal $((total / 1024)) MB, hugepages $((hp * hps / 1024)) MB ($hp x $hps kB), MemAvailable $((avail / 1024)) MB"
	if [ "$((avail / 1024))" -ge "$MIN_AVAILABLE_MB" ]; then record mem "$l" PASS "$val (floor $MIN_AVAILABLE_MB MB)"
	else record mem "$l" FAIL "$val (floor $MIN_AVAILABLE_MB MB)"; fi
	for u in $units; do
		if grep -qx "unit_$u=active" "$out"; then record 9-units "$l" PASS "$u active"
		else record 9-units "$l" FAIL "$u: $(sed -n "s/^unit_$u=//p" "$out")"; fi
	done
	if grep -q '^journal_disk_usage=unreadable' "$out"; then record 9-journal "$l" FAIL "journalctl --disk-usage unreadable"
	else record 9-journal "$l" PASS "$(sed -n 's/^journal_disk_usage=//p' "$out")"; fi
	if grep -q '^dropin_missing=' "$out"; then record 9-oom "$l" FAIL "$(grep '^dropin_missing=' "$out" | tr '\n' ' ')"
	else record 9-oom "$l" PASS "OOMScoreAdjust drop-ins present for:$units"; fi
	local rules
	rules=$(sed -n 's/^imds_rules=//p' "$out")
	if [ "${rules:-0}" -gt 0 ]; then record 9-imds "$l" PASS "iptables -S $(imds_chain): $rules rules"
	else record 9-imds "$l" FAIL "iptables -S $(imds_chain) lists no rules"; fi
}

# imds_and_ssh LABEL WHEN: check 9's instance metadata and port 22, across the account.
imds_and_ssh() {
	local l=$1 when=$2 bad sgs
	use_account "$l"
	# shellcheck disable=SC2016 # JMESPath backticks
	bad=$(aws --region "$REGION" ec2 describe-instances \
		--filters Name=instance-state-name,Values=pending,running,stopping,stopped \
		--query 'Reservations[].Instances[?MetadataOptions.HttpTokens!=`required`].InstanceId' --output text)
	if [ -z "$bad" ]; then record 9-imdsv2 "$l" PASS "$when: HttpTokens=required on every instance"
	else record 9-imdsv2 "$l" FAIL "$when: HttpTokens not required on $bad"; fi
	sgs=$TMPDIR/sgs.json
	aws --region "$REGION" ec2 describe-security-groups --output json > "$sgs"
	bad=$(py sg22 "$sgs")
	if [ -z "$bad" ]; then record 9-ssh "$l" PASS "$when: no security group admits port 22"
	else record 9-ssh "$l" FAIL "$when: $bad"; fi
}

step3() {
	local l=$1 stack=${A_STACK[$1]} ws n v alb
	use_account "$l"
	ws=$(agent_ws "$stack")
	scp_args "$l" "$AGENT_ROOT"
	tofu_step "$l" step3-cert agent "$AGENT_ROOT" "$ws" noquota "$stack" -- \
		bash "$STANDUP/step3-agent-pair.sh" cert "${SCP_ARGS[@]}"
	while IFS=$'\t' read -r n v; do
		grep -qF "$(printf 'dns\t%s\t%s\t' "$l" "$n")" "$RUN/ledger.tsv" || dns_add "$l" validation "$n" "$v"
	done < <(tf_output "$l" agent "$AGENT_ROOT" "$ws" certificate_validation_records |
		python3 -c 'import json, sys; [print(r["name"] + "\t" + r["value"]) for r in json.load(sys.stdin)]')
	tofu_step "$l" step3-apply agent "$AGENT_ROOT" "$ws" quota "$stack" -- \
		bash "$STANDUP/step3-agent-pair.sh" apply "${SCP_ARGS[@]}"
	alb=$(tf_output "$l" agent "$AGENT_ROOT" "$ws" alb_dns_name | py jget -)
	dns_add "$l" host "$AGENT_HOST" "$alb"
	dns_add "$l" host "$GATEWAY_HOST" "$alb"
	# deploy.sh writes these outside any state; the teardown deletes them.
	tf_output "$l" agent "$AGENT_ROOT" "$ws" deploy > "$RUN/$l-agent-deploy.json"
	for n in agent gateway; do ledger param "$l" "$(py jget "$RUN/$l-agent-deploy.json" env_param "$n")"; done
}

# tags_of INSTANCE KEY: one tag's value.
tags_of() {
	aws --region "$REGION" ec2 describe-tags --filters Name=resource-id,Values="$1" Name=key,Values="$2" \
		--query 'Tags[0].Value' --output text
}

# Check 7: each CI role, and the engineer's role when given, allows what its job needs and nothing across the line.
check7() {
	local l=$1 stack=${A_STACK[$1]} other part acct ci dep e2b oe2b inst iarn doc ews state team oteam
	use_account "$l"
	other=$(other_stack "$stack") part=${A_PART[$l]} acct=${A_ACCT[$l]}
	ci=$(tf_output "$l" ci-role "$CI_ROOT" default role_arns | py jget - "$stack")
	dep=$(tf_output "$l" ci-role "$CI_ROOT" default agent_role_arns | py jget - "$stack")
	e2b=$(e2b_name "$stack") oe2b=$(e2b_name "$other") ews=$(e2b_ws "$stack")
	inst=$(asg_instance "$e2b")
	iarn=arn:$part:ec2:$REGION:$acct:instance/$inst
	doc=arn:$part:ssm:$REGION::document/AWS-RunShellScript
	state=arn:$part:s3:::${A_BUCKET[$l]}
	team=$(tf_output "$l" e2b "$E2B_ROOT" "$ews" team_key_parameter | py jget -)
	oteam=${team/\/$e2b\//\/$oe2b\/}
	local tp tb tn
	tp=$(tags_of "$inst" project) tb=$(tags_of "$inst" backend) tn=$(tags_of "$inst" Name)

	say "check 7: $ci"
	sim "$l" "$ci" allow ssm:SendCommand "$doc"
	sim "$l" "$ci" allow ssm:SendCommand "$iarn" "ssm:resourceTag/project=$tp" "ssm:resourceTag/backend=$tb" "ssm:resourceTag/Name=$tn"
	sim "$l" "$ci" allow autoscaling:DescribeAutoScalingGroups '*'
	sim "$l" "$ci" allow ssm:GetCommandInvocation '*'
	sim "$l" "$ci" deny ssm:SendCommand "$iarn" "ssm:resourceTag/project=$tp" "ssm:resourceTag/backend=$tb" "ssm:resourceTag/Name=$oe2b"
	sim "$l" "$ci" deny s3:GetObject "$state/$(state_key "$E2B_ROOT" "$ews")"
	sim "$l" "$ci" deny ssm:GetParameter "arn:$part:ssm:$REGION:$acct:parameter$team"
	sim "$l" "$ci" deny ec2:CreateTags '*'
	sim "$l" "$ci" deny iam:CreateRole '*'
	sim "$l" "$ci" deny iam:PassRole '*'

	local d=$RUN/$l-agent-deploy.json agent aw ap as ostate
	agent=$(py jget "$d" instance_id agent)
	aw=arn:$part:ec2:$REGION:$acct:instance/$agent
	ap=$(tags_of "$agent" project) as=$(tags_of "$agent" stack)
	ostate=$(state_key "$AGENT_ROOT" "$(agent_ws "$other")")
	say "check 7: $dep"
	sim "$l" "$dep" allow s3:ListBucket "$state"
	sim "$l" "$dep" allow s3:GetObject "$state/$(state_key "$AGENT_ROOT" "$(agent_ws "$stack")")"
	sim "$l" "$dep" allow s3:PutObject "arn:$part:s3:::$(py jget "$d" bucket)/src/rehearsal.tar.gz"
	sim "$l" "$dep" allow ssm:PutParameter "arn:$part:ssm:$REGION:$acct:parameter$(py jget "$d" env_param agent)"
	sim "$l" "$dep" allow ssm:PutParameter "arn:$part:ssm:$REGION:$acct:parameter$(py jget "$d" env_param gateway)"
	sim "$l" "$dep" allow ssm:GetParameter "arn:$part:ssm:$REGION:$acct:parameter$team"
	sim "$l" "$dep" allow ssm:SendCommand "$doc"
	sim "$l" "$dep" allow ssm:SendCommand "$aw" "ssm:resourceTag/project=$ap" "ssm:resourceTag/stack=$as"
	sim "$l" "$dep" allow kms:Decrypt '*' "kms:ViaService=ssm.$REGION.amazonaws.com"
	sim "$l" "$dep" deny kms:Decrypt '*'
	sim "$l" "$dep" deny s3:GetObject "$state/$(state_key "$E2B_ROOT" "$ews")"
	sim "$l" "$dep" deny s3:GetObject "$state/$ostate"
	sim "$l" "$dep" deny ssm:GetParameter "arn:$part:ssm:$REGION:$acct:parameter$oteam"
	sim "$l" "$dep" deny ssm:SendCommand "$aw" "ssm:resourceTag/project=$ap" "ssm:resourceTag/stack=$other"
	sim "$l" "$dep" deny ec2:CreateTags '*'
	sim "$l" "$dep" deny iam:CreateRole '*'
	sim "$l" "$dep" deny iam:PassRole '*'

	local ev
	ev=ENGINEER_ROLE_ARN_$(upper "$l")
	if [ -z "${!ev:-}" ] && [ -n "${IDC_PROFILE:-}" ]; then
		engineer_set "$l" "$d" "$team" || { record 7 "$l" FAIL "engineer's permission set: $IDC_ERR"; return 0; }
		printf -v "$ev" '%s' "$IDC_ROLE"
	fi
	if [ -z "${!ev:-}" ]; then
		record 7 "$l" SKIP "engineer's role: set $ev; the role is a permission set built by hand (guide, Appendix A row 12), not in any root"
		return 0
	fi
	say "check 7: ${!ev}"
	sim "$l" "${!ev}" allow ssm:GetParameter "arn:$part:ssm:$REGION:$acct:parameter$team"
	sim "$l" "${!ev}" allow ssm:SendCommand "$aw" "ssm:resourceTag/project=$ap" "ssm:resourceTag/stack=$as"
	sim "$l" "${!ev}" deny s3:GetObject "$state/$(state_key "$E2B_ROOT" "$ews")"
	sim "$l" "${!ev}" deny ec2:CreateTags '*'
	sim "$l" "${!ev}" deny autoscaling:CreateOrUpdateTags '*'
	sim "$l" "${!ev}" deny iam:CreateRole '*'
}

# Check 8: the bucket policy lets the admin roles read E2B state and refuses everyone else.
check8() {
	local l=$1 stack=${A_STACK[$1]} key akey me sp out
	use_account "$l"
	key=$(state_key "$E2B_ROOT" "$(e2b_ws "$stack")")
	akey=$(state_key "$AGENT_ROOT" "$(agent_ws "$stack")")
	me=$(caller_role_arn)
	# shellcheck disable=SC2086 # the patterns are a space-separated list
	py anymatch "$me" $ADMIN_ROLE_PATTERNS || record 8 "$l" FAIL "the run's own role $me matches no ADMIN_ROLE_PATTERNS, so the admin half cannot be tested"
	if aws --region "$REGION" s3api get-object --bucket "$STATE_BUCKET" --key "$key" "$TMPDIR/e2b-state" >/dev/null 2>"$TMPDIR/e2b-state.err"; then
		record 8 "$l" PASS "an admin role reads $key"
	else
		record 8 "$l" FAIL "an admin role cannot read $key: $(tr '\n' ' ' < "$TMPDIR/e2b-state.err")"
	fi
	rm -f "$TMPDIR/e2b-state" "$TMPDIR/e2b-state.err"
	sp=SECOND_PROFILE_$(upper "$l")
	if [ -z "${!sp:-}" ] && [ -n "${IDC_PROFILE:-}" ]; then
		reader_set "$l" || { record 8 "$l" FAIL "reader permission set: $IDC_ERR"; return 0; }
		printf -v "$sp" '%s' "rehearsal-reader-$l"
	fi
	if [ -z "${!sp:-}" ]; then
		record 8 "$l" SKIP "second permission set: set $sp to a profile outside ADMIN_ROLE_PATTERNS that can read the bucket"
		return 0
	fi
	# Its read of the agent state proves it can reach the bucket, so the refusal below is the deny's doing.
	# A permission set Identity Center has just provisioned can report SUCCEEDED minutes before its
	# role answers, so the first read is retried for up to five minutes before it counts as a failure.
	local tries=0 err
	until AWS_CONFIG_FILE=${SECOND_AWS_CONFIG:-${AWS_CONFIG_FILE:-$HOME/.aws/config}} AWS_PROFILE=${!sp} aws --region "$REGION" s3api get-object --bucket "$STATE_BUCKET" --key "$akey" "$TMPDIR/agent-state" >/dev/null 2>"$TMPDIR/agent-state.err"; do
		tries=$((tries + 1))
		if [ "$tries" -ge 20 ]; then
			err=$(tr '\n' ' ' < "$TMPDIR/agent-state.err")
			rm -f "$TMPDIR/agent-state" "$TMPDIR/agent-state.err"
			record 8 "$l" FAIL "$sp cannot read the agent state either, so a refusal would prove nothing: $err"
			return 0
		fi
		sleep 15
	done
	[ "$tries" -eq 0 ] || echo "   $sp read the agent state after $tries retries"
	rm -f "$TMPDIR/agent-state" "$TMPDIR/agent-state.err"
	if out=$(AWS_CONFIG_FILE=${SECOND_AWS_CONFIG:-${AWS_CONFIG_FILE:-$HOME/.aws/config}} AWS_PROFILE=${!sp} aws --region "$REGION" s3api get-object --bucket "$STATE_BUCKET" --key "$key" "$TMPDIR/e2b-state" 2>&1); then
		rm -f "$TMPDIR/e2b-state"
		record 8 "$l" FAIL "$sp read $key"
	elif [[ "$out" == *AccessDenied* ]]; then
		record 8 "$l" PASS "$sp is refused $key (AccessDenied) and reads $akey"
	else
		record 8 "$l" FAIL "$sp got something other than AccessDenied: $out"
	fi
}

# The template, the contract suite and a real deploy, on the non-production stack.
deploy_and_contract() {
	local l=$1 inst
	use_account "$l"
	inst=$(asg_instance "$(e2b_name "${A_STACK[$l]}")")
	if skipped contract; then
		record contract "$l" SKIP "SKIP_STEPS names contract"
	else
		run_logged "$l-template" bash "$TEMPLATE_DIR/build-on-host.sh" "$inst" "$AWS_PROFILE"
		[ "$RC" = 0 ] || { show_tail; record template "$l" FAIL "build-on-host.sh exit $RC"; }
		record template "$l" PASS "template built on $inst"
		run_logged "$l-contract" bash "$TEMPLATE_DIR/run-contract-on-host.sh" "$inst" "$AWS_PROFILE"
		[ "$RC" = 0 ] || { show_tail; record contract "$l" FAIL "run-contract-on-host.sh exit $RC"; }
		record contract "$l" PASS "$(awk 'match($0, /[0-9]+ passed[^=]*/) {m = substr($0, RSTART, RLENGTH)} END {print m}' "$LOG")"
	fi
	if skipped deploy; then
		record deploy "$l" SKIP "SKIP_STEPS names deploy"
	elif [ -z "${REHEARSAL_DOPPLER_CONFIG:-}" ]; then
		record deploy "$l" SKIP "set REHEARSAL_DOPPLER_CONFIG to a secrets-store config holding throwaway values for every key agent.keys and gateway.keys name"
	else
		local -a e=(STACK="${A_STACK[$l]}" DOPPLER_CONFIG="$REHEARSAL_DOPPLER_CONFIG" TF=tofu TF_DATA_DIR="$(tfdata "$l" agent)")
		[ -z "${REHEARSAL_DEPLOY_REF:-}" ] || e+=(AGENT_DEPLOY_REF="$REHEARSAL_DEPLOY_REF")
		[ -z "${REHEARSAL_UNMERGED_REASON:-}" ] || e+=(AGENT_AWS_DEPLOY_UNMERGED="$REHEARSAL_UNMERGED_REASON")
		run_logged "$l-deploy" env "${e[@]}" bash "$AGENT_ROOT/deploy.sh"
		[ "$RC" = 0 ] || { show_tail; record deploy "$l" FAIL "deploy.sh exit $RC"; }
		record deploy "$l" PASS "$(awk '/healthz serves/ {m = $0} END {print m}' "$LOG")"
		check_clean "$l" deploy
	fi
}

# Check 14: replace the E2B host the way a failed instance is replaced, then re-plan both roots. The E2B root must show
# no change, and the agent root only routes and security-group rules.
drift() {
	local l=$1 stack=${A_STACK[$1]} name old new t aid st plan bad when
	use_account "$l"
	if skipped drift; then record 14 "$l" SKIP "SKIP_STEPS names drift"; return 0; fi
	name=$(e2b_name "$stack")
	old=$(asg_instance "$name") t=$(date -u +%s)
	say "check 14: replacing $old"
	aws --region "$REGION" autoscaling terminate-instance-in-auto-scaling-group --instance-id "$old" \
		--no-should-decrement-desired-capacity >/dev/null
	new=None
	for _ in $(seq 1 40); do
		sleep 30
		new=$(asg_instance "$name")
		[ "$new" = None ] || [ "$new" = "$old" ] || break
	done
	[ "$new" != None ] && [ "$new" != "$old" ] || record 14 "$l" FAIL "no replacement instance in 20 minutes"
	aid=$(aws --region "$REGION" ssm list-associations --association-filter-list key=Name,value="$name-host-config" \
		--query 'Associations[0].AssociationId' --output text)
	# A host that joins the association's targets gets its run recorded against the instance, not as a new
	# association execution, so the new host's own status is the one read.
	st=none
	for _ in $(seq 1 40); do
		read -r when st < <(aws --region "$REGION" ssm describe-instance-associations-status --instance-id "$new" \
			--query "InstanceAssociationStatusInfos[?AssociationId=='$aid'] | [0].[ExecutionDate,Status]" \
			--output text 2>/dev/null || echo "0 none")
		[ "$(date -u -d "$when" +%s 2>/dev/null || echo 0)" -lt "$t" ] || case "$st" in Success | Failed) break ;; esac
		st=none
		sleep 30
	done
	[ "$st" = Success ] || record 14 "$l" FAIL "the association on $new ended $st"
	host_checks "$l"
	run_logged "$l-drift-e2b" env -u APPLY -u PLAN_JSON TF_DATA_DIR="$(tfdata "$l" e2b)" bash "$STANDUP/step2-e2b-host.sh"
	if [ "$RC" = 0 ] && said_no_changes "$LOG"; then record 14 "$l" PASS "E2B root: No changes after replacing $old with $new"
	else show_tail; record 14 "$l" FAIL "E2B root re-plan exit $RC after the replacement"; fi
	plan=$TMPDIR/plans/$l-drift.json
	scp_args "$l" "$AGENT_ROOT"
	run_logged "$l-drift-agent" env -u APPLY PLAN_JSON="$plan" TF_DATA_DIR="$(tfdata "$l" agent)" \
		bash "$STANDUP/step3-agent-pair.sh" apply "${SCP_ARGS[@]}"
	case "$RC" in
	0) record 14 "$l" PASS "agent root: No changes" ;;
	3)
		py changed "$plan" | sed 's/^/   /'
		bad=$(py changed "$plan" | awk -F'\t' '$2 !~ /^(aws_route|aws_vpc_security_group_ingress_rule|aws_security_group_rule)$/ {print $1}')
		if [ -z "$bad" ]; then record 14 "$l" PASS "agent root: only routes and security-group rules change"
		else record 14 "$l" FAIL "agent root: unexpected changes to $(echo "$bad" | tr '\n' ' ')"; fi
		;;
	*) show_tail; record 14 "$l" FAIL "agent root re-plan exit $RC" ;;
	esac
	rm -f "$plan"
	check_clean "$l" "the drift re-plan"
}

workload() {
	local l=$1
	step0 "$l"
	step1 "$l"
	[ "$l" != nonprod ] || forced_failure "$l"
	step2 "$l"
	host_checks "$l"
	imds_and_ssh "$l" "after step 2"
	step3 "$l"
	imds_and_ssh "$l" "after step 3"
	check7 "$l"
	check8 "$l"
	if [ "$l" = nonprod ]; then
		deploy_and_contract "$l"
		drift "$l"
	fi
}

# Step 5: the backup root through lib.sh (it has no step script), then check 11 when its deploy inputs are set.
step5() {
	if skipped 5 || [ -z "${BACKUP_PROFILE:-}" ]; then
		record 5 - SKIP "$(skipped 5 && echo "SKIP_STEPS names 5" || echo "BACKUP_PROFILE unset")"
		record 11 - SKIP "step 5 did not run"
		return 0
	fi
	local l=${HOME_OF[backup]} ws=${BACKUP_STACK:-rehearsal} d bucket
	local -a lock=()
	use_account "$l"
	if [ "${OBJECT_LOCK:-}" = 1 ]; then
		if grep -q '^variable "object_lock_days"' "$BACKUP_ROOT/variables.tf"; then lock=(-var object_lock_days=1)
		else record object-lock "$l" SKIP "OBJECT_LOCK=1: storage-backup/deploy/aws/variables.tf has no object_lock_days"; fi
	fi
	scp_args "$l" "$BACKUP_ROOT"
	tofu_step "$l" step5 backup "$BACKUP_ROOT" "$ws" quota "$ws" -- \
		bash -c "$LIB_DRIVER" lib-driver "$STANDUP" "$BACKUP_ROOT" "$ws" step5 -var stack="$ws" -var region="$REGION" \
		"${lock[@]}" "${SCP_ARGS[@]}"
	d=$RUN/$l-backup-deploy.json
	tf_output "$l" backup "$BACKUP_ROOT" "$ws" deploy > "$d"
	ledger param "$l" "$(py jget "$d" env_param)"
	bucket=$(py jget "$d" backup_bucket)
	ledger backup-bucket "$l" "$bucket"
	if [ -z "${REHEARSAL_BACKUP_DOPPLER_CONFIG:-}" ]; then
		record 11 "$l" SKIP "set REHEARSAL_BACKUP_DOPPLER_CONFIG to a secrets-store config with the keys job.keys names"
		return 0
	fi
	local -a e=(STACK="$ws" DOPPLER_CONFIG="$REHEARSAL_BACKUP_DOPPLER_CONFIG" TF=tofu TF_DATA_DIR="$(tfdata "$l" backup)")
	[ -z "${REHEARSAL_BACKUP_DOPPLER_PROJECT:-}" ] || e+=(DOPPLER_PROJECT="$REHEARSAL_BACKUP_DOPPLER_PROJECT")
	[ -z "${REHEARSAL_UNMERGED_REASON:-}" ] || e+=(STORAGE_BACKUP_DEPLOY_UNMERGED="$REHEARSAL_UNMERGED_REASON")
	run_logged "$l-backup-deploy" env "${e[@]}" bash "$BACKUP_ROOT/deploy.sh"
	[ "$RC" = 0 ] || { show_tail; record 11 "$l" FAIL "storage-backup deploy.sh exit $RC"; }
	run_logged "$l-backup-run-now" env "${e[@]}" bash "$BACKUP_ROOT/deploy.sh" --run-now
	[ "$RC" = 0 ] || { show_tail; record 11 "$l" FAIL "deploy.sh --run-now exit $RC"; }
	local manifest=""
	say "waiting up to ${BACKUP_RUN_TIMEOUT_MIN:-120} minutes for a manifest under snapshots/"
	for _ in $(seq 1 "${BACKUP_RUN_TIMEOUT_MIN:-120}"); do
		# Every key, across every page, then the first manifest. A JMESPath filter in --query runs once per
		# page, so with more than one page of objects it prints "None" per page and never reads as empty.
		manifest=$(aws --region "$REGION" s3api list-objects-v2 --bucket "$bucket" --prefix snapshots/ \
			--query 'Contents[].Key' --output text 2>/dev/null | tr '\t' '\n' | grep -m 1 '/MANIFEST\.json$' || true)
		[ -z "$manifest" ] || break
		sleep 60
	done
	if [ -z "$manifest" ]; then
		record 11 "$l" FAIL "no snapshots/*/MANIFEST.json in ${BACKUP_RUN_TIMEOUT_MIN:-120} minutes"
		return 0
	fi
	record 11 "$l" PASS "a run landed $manifest"
	: > "$TMPDIR/empty"
	local out
	if out=$(aws --region "$REGION" s3api put-object --bucket "$bucket" --key "$manifest" --body "$TMPDIR/empty" 2>&1); then
		record 11 "$l" FAIL "a PUT onto $manifest without If-None-Match succeeded"
	elif [[ "$out" == *AccessDenied* ]]; then
		record 11 "$l" PASS "a PUT onto $manifest without If-None-Match is refused (AccessDenied)"
	else
		record 11 "$l" FAIL "the PUT failed, but not with AccessDenied: $out"
	fi
	[[ " ${lock[*]} " == *" object_lock_days=1 "* ]] || return 0
	# Object Lock: the job's checksummed PUTs landed (the manifest above), each version is locked, and deleting one
	# without the governance bypass is refused even for this account's admin.
	local mode vid
	read -r mode vid < <(aws --region "$REGION" s3api head-object --bucket "$bucket" --key "$manifest" \
		--query '[ObjectLockMode,VersionId]' --output text)
	if [ "$mode" = GOVERNANCE ]; then record object-lock "$l" PASS "$manifest is locked in GOVERNANCE mode"
	else record object-lock "$l" FAIL "$manifest has ObjectLockMode $mode, not GOVERNANCE"; fi
	if out=$(aws --region "$REGION" s3api delete-object --bucket "$bucket" --key "$manifest" --version-id "$vid" 2>&1); then
		record object-lock "$l" FAIL "an admin deleted a locked version without the governance bypass"
	elif [[ "$out" == *AccessDenied* ]]; then
		record object-lock "$l" PASS "deleting the locked version without the bypass is refused (AccessDenied)"
	else
		record object-lock "$l" FAIL "the delete failed, but not with AccessDenied: $out"
	fi
}

# Step 6: the custodial stack in each workload account (or only in KEYS_PROFILE's), each with a stand-in old key in
# another account and the overlap set, then check 12. vercel_environment follows the account's stack: production in
# the production account, preview in the other.
step6() {
	local missing=() v l
	for v in VERCEL_TEAM CUSTODIAL_VERCEL_PROJECTS; do [ -n "${!v:-}" ] || missing+=("$v"); done
	if skipped 6 || [ ${#missing[@]} != 0 ]; then
		record 6 - SKIP "$(skipped 6 && echo "SKIP_STEPS names 6" || echo "unset: ${missing[*]}")"
		record 12 - SKIP "step 6 did not run"
		return 0
	fi
	if [ -n "${KEYS_PROFILE:-}" ]; then step6_in "${HOME_OF[keys]}"; return 0; fi
	for l in nonprod prod; do step6_in "$l"; done
}

# vercel_env LABEL: the Vercel environment whose tokens the account's custodial role trusts.
vercel_env() { [ "${A_STACK[$1]:-}" = production ] && echo production || echo preview; }

step6_in() {
	local l=$1 ol="" k caller ctx old ws=${CUSTODIAL_STACK:-rehearsal} flag new topic policy
	for k in nonprod prod; do [ "${A_ACCT[$k]}" = "${A_ACCT[$l]}" ] || { ol=$k; break; }; done
	use_account "$l"
	caller=$(caller_role_arn)
	ctx=$(custodial_context_key)

	use_account "$ol"
	policy=$TMPDIR/old-key-policy.json
	python3 - "${A_PART[$ol]}" "${A_ACCT[$ol]}" "$caller" > "$policy" <<-'PY'
		import json, sys
		part, acct, caller = sys.argv[1:4]
		print(json.dumps({"Version": "2012-10-17", "Statement": [
		    {"Sid": "Account", "Effect": "Allow", "Principal": {"AWS": f"arn:{part}:iam::{acct}:root"},
		     "Action": "kms:*", "Resource": "*"},
		    {"Sid": "RewrapCaller", "Effect": "Allow", "Principal": {"AWS": caller},
		     "Action": "kms:ReEncryptFrom", "Resource": "*"}]}))
	PY
	old=$(aws --region "$REGION" kms create-key --description "rehearsal: stands in for a previous custodial key" \
		--policy "file://$policy" --query KeyMetadata.Arn --output text)
	ledger created-old-key "$ol" "$old"
	head -c 32 /dev/urandom > "$TMPDIR/plain"
	aws --region "$REGION" kms encrypt --key-id "$old" --plaintext "fileb://$TMPDIR/plain" \
		--encryption-context "$ctx=users:rehearsal" --query CiphertextBlob --output text | base64 -d > "$TMPDIR/blob"
	rm -f "$TMPDIR/plain"

	use_account "$l"
	# shellcheck disable=SC2016 # JMESPath backticks
	if [ "$(aws iam list-open-id-connect-providers --query \
		"length(OpenIDConnectProviderList[?ends_with(Arn, \`/oidc.vercel.com/$VERCEL_TEAM\`)])" --output text)" = 0 ]; then
		flag=true
	else
		flag=false
	fi
	ledger kms-flag "$l" "$flag" "$old" "$caller"
	scp_args "$l" "$KMS_ROOT"
	local -a kv=()
	mapfile -t kv < <(kms_vars "$l")
	tofu_step "$l" step6 custodial "$KMS_ROOT" "$ws" noquota "$ws" -- \
		bash -c "$LIB_DRIVER" lib-driver "$STANDUP" "$KMS_ROOT" "$ws" step6 "${kv[@]}"
	new=$(tf_output "$l" custodial "$KMS_ROOT" "$ws" key_arn | py jget -)
	topic=$(tf_output "$l" custodial "$KMS_ROOT" "$ws" alarm_topic_arn | py jget -)

	local out
	out=$(aws --region "$REGION" kms re-encrypt --dry-run --dry-run-modifiers IGNORE_CIPHERTEXT \
		--ciphertext-blob "fileb://$TMPDIR/blob" --source-key-id "$old" --destination-key-id "$new" \
		--source-encryption-context "$ctx=users:rehearsal" --destination-encryption-context "$ctx=users:rehearsal" 2>&1 || true)
	if [[ "$out" == *DryRunOperationException* ]]; then
		record 12 "$l" PASS "re-encrypt dry run from ${A_ACCT[$ol]}'s key to this account's: DryRunOperationException"
	else
		record 12 "$l" FAIL "re-encrypt dry run: $out"
	fi

	# A no-op PutKeyPolicy, then the topic's published-message metric within 5 minutes of it.
	aws --region "$REGION" kms get-key-policy --key-id "$new" --policy-name default --query Policy --output text > "$TMPDIR/key-policy.json"
	local t ts hit=""
	t=$(date -u +%s)
	aws --region "$REGION" kms put-key-policy --key-id "$new" --policy-name default --policy "file://$TMPDIR/key-policy.json"
	say "check 12: waiting for ${topic##*:} to publish (CloudWatch metrics lag a few minutes)"
	for _ in $(seq 1 20); do
		sleep 30
		# shellcheck disable=SC2016 # JMESPath backticks
		ts=$(aws --region "$REGION" cloudwatch get-metric-statistics --namespace AWS/SNS --metric-name NumberOfMessagesPublished \
			--dimensions Name=TopicName,Value="${topic##*:}" --start-time "$(date -u -d "@$((t - 120))" +%FT%TZ)" \
			--end-time "$(date -u +%FT%TZ)" --period 60 --statistics Sum \
			--query 'Datapoints[?Sum > `0`].Timestamp' --output text)
		for k in $ts; do [ "$(date -u -d "$k" +%s)" -le $((t + 300)) ] && hit=$k; done
		[ -z "$hit" ] || break
	done
	if [ -n "$hit" ]; then record 12 "$l" PASS "PutKeyPolicy at $(date -u -d "@$t" +%TZ) reached ${topic##*:} (datapoint $hit)"
	else record 12 "$l" FAIL "no message on ${topic##*:} within 5 minutes of the PutKeyPolicy (an account with no trail delivers none)"; fi
	rm -f "$TMPDIR/blob" "$TMPDIR/key-policy.json"
}

# kms_vars LABEL: the custodial stack's variables, from the ledger (the same for apply and destroy).
kms_vars() {
	local l=$1 flag old caller
	read -r flag old caller < <(awk -F'\t' -v l="$l" '$1 == "kms-flag" && $2 == l {print $3, $4, $5}' "$RUN/ledger.tsv")
	scp_args "$l" "$KMS_ROOT"
	printf '%s\n' -var "stack=${CUSTODIAL_STACK:-rehearsal}" -var "region=$REGION" -var "vercel_team=$VERCEL_TEAM" \
		-var "vercel_projects=$CUSTODIAL_VERCEL_PROJECTS" -var "vercel_environment=$(vercel_env "$l")" \
		-var "create_oidc_provider=$flag" -var "previous_key_arns=[\"$old\"]" \
		-var "rewrap_principal_arns=[\"$caller\"]" "${SCP_ARGS[@]}"
}

# --- The boundary SCP's stand-in (SCP_TEST=1) ----------------------------------------------------------------------

BOUNDARY_DENY=alpha-rehearsal-require-boundary
# boundary_setup LABEL: a boundary policy unless PERMISSIONS_BOUNDARY_ARN_<LABEL> names one, then the deny an SCP
# requiring it would carry, inline on this run's own role. iam:PermissionsBoundary is a condition key of all five
# actions (the IAM service authorization reference).
boundary_setup() {
	local l=$1 b role arn
	use_account "$l"
	b=PERMISSIONS_BOUNDARY_ARN_$(upper "$l")
	if [ -z "${!b:-}" ]; then
		arn=$(aws iam create-policy --policy-name alpha-rehearsal-boundary --description "rehearsal: a boundary that permits everything" \
			--policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}' \
			--query Policy.Arn --output text)
		ledger created-boundary "$l" "$arn"
		printf -v "$b" '%s' "$arn"
		export "${b?}"
	fi
	role=$(caller_role_arn)
	python3 - "${!b}" > "$TMPDIR/boundary-deny.json" <<-'PY'
		import json, sys
		print(json.dumps({"Version": "2012-10-17", "Statement": [
		    {"Sid": "RolesCarryTheBoundary", "Effect": "Deny",
		     "Action": ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:PutRolePermissionsBoundary"],
		     "Resource": "*", "Condition": {"StringNotEquals": {"iam:PermissionsBoundary": sys.argv[1]}}},
		    {"Sid": "TheBoundaryStays", "Effect": "Deny", "Action": "iam:DeleteRolePermissionsBoundary", "Resource": "*"}]}))
	PY
	aws iam put-role-policy --role-name "${role##*/}" --policy-name "$BOUNDARY_DENY" --policy-document "file://$TMPDIR/boundary-deny.json"
	ledger boundary-deny "$l" "${role##*/}"
	record scp "$l" NOTE "the boundary SCP stands in as $BOUNDARY_DENY on ${role##*/}, requiring ${!b##*/}"
	sleep 10 # IAM changes take a few seconds to apply
}

# --- Identity Center (checks 7 and 8) ---------------------------------------------------------------------------------

IDC_TAG=rehearsal-idc
idc() { AWS_PROFILE=$IDC_PROFILE aws --region "${IDC_REGION:?set IDC_REGION}" "$@"; }

# idc_init: the instance, its identity store and IDC_USER_NAME's id, once.
idc_init() {
	[ -z "${IDC_INSTANCE:-}" ] || return 0
	read -r IDC_INSTANCE IDC_STORE < <(idc sso-admin list-instances --query 'Instances[0].[InstanceArn,IdentityStoreId]' --output text)
	IDC_USER=$(idc identitystore get-user-id --identity-store-id "$IDC_STORE" --alternate-identifier \
		"{\"UniqueAttribute\":{\"AttributePath\":\"userName\",\"AttributeValue\":\"${IDC_USER_NAME:?set IDC_USER_NAME}\"}}" \
		--query UserId --output text)
}

# idc_set NAME POLICY_FILE: a tagged permission set with POLICY_FILE inline; prints its ARN.
idc_set() {
	local arn
	arn=$(idc sso-admin create-permission-set --instance-arn "$IDC_INSTANCE" --name "$1" --session-duration PT1H \
		--description "rehearsal: deleted at teardown" --tags Key=purpose,Value=$IDC_TAG --query PermissionSet.PermissionSetArn --output text)
	ledger idc-set - "$arn"
	idc sso-admin put-inline-policy-to-permission-set --instance-arn "$IDC_INSTANCE" --permission-set-arn "$arn" \
		--inline-policy "file://$2" >/dev/null
	echo "$arn"
}

# idc_assign SET_ARN ACCOUNT: assign the user and wait for the role to be provisioned in ACCOUNT.
idc_assign() {
	local req st _
	req=$(idc sso-admin create-account-assignment --instance-arn "$IDC_INSTANCE" --permission-set-arn "$1" \
		--target-type AWS_ACCOUNT --target-id "$2" --principal-type USER --principal-id "$IDC_USER" \
		--query AccountAssignmentCreationStatus.RequestId --output text)
	for _ in $(seq 1 60); do
		st=$(idc sso-admin describe-account-assignment-creation-status --instance-arn "$IDC_INSTANCE" \
			--account-assignment-creation-request-id "$req" --query 'AccountAssignmentCreationStatus.[Status,FailureReason]' --output text)
		case "$st" in SUCCEEDED*) return 0 ;; FAILED*) IDC_ERR="assignment in $2: $st"; return 1 ;; esac
		sleep 5
	done
	IDC_ERR="assignment in $2 still $st after 5 minutes"
	return 1
}

# idc_role LABEL SET_NAME: the role Identity Center provisioned for SET_NAME in LABEL's account.
idc_role() {
	use_account "$1"
	aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/ \
		--query "Roles[?starts_with(RoleName, 'AWSReservedSSO_$2_')].Arn | [0]" --output text
}

# engineer_set LABEL AGENT_DEPLOY_JSON TEAM_PARAM: Appendix A row 12 for LABEL's account, from engineer-policy.sh;
# sets IDC_ROLE to its provisioned role.
engineer_set() {
	local l=$1 d=$2 name=alpha-rehearsal-eng-$1 keys srcs params bd arn
	IDC_ERR="IDC_PROFILE is set"
	idc_init || { IDC_ERR="no instance or no user $IDC_USER_NAME"; return 1; }
	keys=$(state_key "$AGENT_ROOT" "$(agent_ws "${A_STACK[$l]}")")
	srcs=$(py jget "$d" bucket)
	params="$(py jget "$d" env_param agent) $(py jget "$d" env_param gateway)"
	bd=$RUN/$l-backup-deploy.json
	if [ "${HOME_OF[backup]:-}" = "$l" ] && [ -s "$bd" ]; then
		keys+=" $(state_key "$BACKUP_ROOT" "${BACKUP_STACK:-rehearsal}")"
		srcs+=" $(py jget "$bd" source_bucket)" params+=" $(py jget "$bd" env_param)"
	fi
	ACCOUNT=${A_ACCT[$l]} PARTITION=${A_PART[$l]} REGION=$REGION STATE_BUCKET=${A_BUCKET[$l]} STATE_KEYS=$keys \
		SOURCE_BUCKETS=$srcs ENV_PARAMS=$params TEAM_KEY_PARAMS=$3 bash "$STANDUP/engineer-policy.sh" > "$TMPDIR/$name.json"
	arn=$(idc_set "$name" "$TMPDIR/$name.json") || { IDC_ERR="create-permission-set $name"; return 1; }
	idc_assign "$arn" "${A_ACCT[$l]}" || return 1
	IDC_ROLE=$(idc_role "$l" "$name")
	[[ "$IDC_ROLE" == arn:* ]] || { IDC_ERR="no AWSReservedSSO_${name}_ role in ${A_ACCT[$l]}"; return 1; }
}

# reader_set LABEL: one shared set that may read either state bucket whole (check 8 needs the bucket policy, not the
# set, to refuse the E2B state), assigned in LABEL's account, and a profile for it in SECOND_AWS_CONFIG.
reader_set() {
	local l=$1 name=alpha-rehearsal-state-reader k session
	idc_init || { IDC_ERR="no instance or no user $IDC_USER_NAME"; return 1; }
	if [ -z "${READER_ARN:-}" ]; then
		python3 - "${A_PART[nonprod]}" "${A_BUCKET[nonprod]}" "${A_BUCKET[prod]}" > "$TMPDIR/$name.json" <<-'PY'
			import json, sys
			part, *bs = sys.argv[1:]
			print(json.dumps({"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": ["s3:GetObject", "s3:ListBucket"],
			    "Resource": [r for b in bs for r in (f"arn:{part}:s3:::{b}", f"arn:{part}:s3:::{b}/*")]},
			    {"Effect": "Allow", "Action": "kms:Decrypt", "Resource": "*",
			     "Condition": {"StringLike": {"kms:ViaService": "s3.*.amazonaws.com"}}}]}))
		PY
		READER_ARN=$(idc_set "$name" "$TMPDIR/$name.json") || { IDC_ERR="create-permission-set $name"; return 1; }
		SECOND_AWS_CONFIG=$TMPDIR/aws-config
		cat "${AWS_CONFIG_FILE:-$HOME/.aws/config}" > "$SECOND_AWS_CONFIG"
	fi
	idc_assign "$READER_ARN" "${A_ACCT[$l]}" || return 1
	session=$(AWS_PROFILE=$IDC_PROFILE aws configure get sso_session)
	printf '\n[profile rehearsal-reader-%s]\nsso_session = %s\nsso_account_id = %s\nsso_role_name = %s\nregion = %s\n' \
		"$l" "$session" "${A_ACCT[$l]}" "$name" "$REGION" >> "$SECOND_AWS_CONFIG"
}

# idc_sweep: every account assignment and permission set tagged purpose=rehearsal-idc, whatever stopped the run (and
# whatever an earlier run left).
idc_sweep() {
	[ -n "${IDC_PROFILE:-}" ] || return 0
	idc_init 2>/dev/null || { td - "read the Identity Center instance" false; return 0; }
	local set acct tag req st _
	for set in $(idc sso-admin list-permission-sets --instance-arn "$IDC_INSTANCE" --query 'PermissionSets[]' --output text); do
		tag=$(idc sso-admin list-tags-for-resource --instance-arn "$IDC_INSTANCE" --resource-arn "$set" \
			--query "Tags[?Key=='purpose'].Value | [0]" --output text)
		[ "$tag" = "$IDC_TAG" ] || continue
		for acct in $(idc sso-admin list-accounts-for-provisioned-permission-set --instance-arn "$IDC_INSTANCE" \
			--permission-set-arn "$set" --query 'AccountIds[]' --output text); do
			while read -r ptype pid; do
				[ -n "$pid" ] || continue
				req=$(idc sso-admin delete-account-assignment --instance-arn "$IDC_INSTANCE" --permission-set-arn "$set" \
					--target-type AWS_ACCOUNT --target-id "$acct" --principal-type "$ptype" --principal-id "$pid" \
					--query AccountAssignmentDeletionStatus.RequestId --output text)
				for _ in $(seq 1 60); do
					st=$(idc sso-admin describe-account-assignment-deletion-status --instance-arn "$IDC_INSTANCE" \
						--account-assignment-deletion-request-id "$req" --query AccountAssignmentDeletionStatus.Status --output text)
					[ "$st" = IN_PROGRESS ] || break
					sleep 5
				done
				if [ "$st" = SUCCEEDED ]; then record teardown - PASS "unassign ${set##*/} in $acct"
				else TEARDOWN_FAILED=1; record teardown - FAIL "unassign ${set##*/} in $acct: $st"; fi
			done < <(idc sso-admin list-account-assignments --instance-arn "$IDC_INSTANCE" --account-id "$acct" \
				--permission-set-arn "$set" --query 'AccountAssignments[].[PrincipalType,PrincipalId]' --output text)
		done
		td - "delete permission set ${set##*/}" idc sso-admin delete-permission-set --instance-arn "$IDC_INSTANCE" --permission-set-arn "$set"
	done
	rm -f "${SECOND_AWS_CONFIG:-}"
}

# Check 6: .github/workflows/org-aws-negative-trust.yml, dispatched on REHEARSAL_REF and on main. A throwaway control
# role per account trusts only that workflow in REHEARSAL_GH_ENV on REHEARSAL_REF; every CI role must refuse its token.
NT_WORKFLOW=org-aws-negative-trust.yml
NT_SECRET=ORG_AWS_NEGATIVE_TRUST
check6() {
	local repo=${REHEARSAL_REPO:-} branch=${REHEARSAL_REF#refs/heads/} l name arn trust main_sha out
	[ -n "$repo" ] || repo=$(sed -E 's/^repo:([^@]+)@[0-9]+\/([^@]+)@[0-9]+$/\1\/\2/' <<< "$ALPHA_SUBJECT")
	if skipped 6; then record 6 - SKIP "SKIP_STEPS names 6"; return 0; fi
	if [ "$branch" = "$REHEARSAL_REF" ]; then record 6 - SKIP "REHEARSAL_REF is a tag; the check dispatches on a branch"; return 0; fi
	if ! gh api "repos/$repo/contents/.github/workflows/$NT_WORKFLOW?ref=main" --silent 2>/dev/null; then
		record 6 - SKIP "$NT_WORKFLOW is not on $repo's main, so it cannot be dispatched"
		return 0
	fi
	local -a control=() refuse=()
	for l in "${ACCOUNTS[@]}"; do
		use_account "$l"
		mapfile -t -O "${#refuse[@]}" refuse < <(for o in role_arns agent_role_arns; do
			tf_output "$l" ci-role "$CI_ROOT" default "$o" | python3 -c 'import json, sys; [print(v) for v in json.load(sys.stdin).values()]'
		done)
		name=alpha-rehearsal-negative-trust-$l
		trust=$TMPDIR/nt-trust-$l.json
		python3 - "${A_PART[$l]}" "${A_ACCT[$l]}" "$ALPHA_SUBJECT:environment:$REHEARSAL_GH_ENV" \
			"$repo/.github/workflows/$NT_WORKFLOW@$REHEARSAL_REF" > "$trust" <<-'PY'
			import json, sys
			part, acct, sub, wf = sys.argv[1:5]
			c = "token.actions.githubusercontent.com"
			print(json.dumps({"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "sts:AssumeRoleWithWebIdentity",
			    "Principal": {"Federated": f"arn:{part}:iam::{acct}:oidc-provider/{c}"},
			    "Condition": {"StringEquals": {f"{c}:aud": "sts.amazonaws.com", f"{c}:sub": sub},
			                  "StringLike": {f"{c}:job_workflow_ref": wf}}}]}))
		PY
		arn=$(aws iam create-role --role-name "$name" --assume-role-policy-document "file://$trust" --max-session-duration 3600 \
			--tags Key=purpose,Value=rehearsal-negative-trust --query Role.Arn --output text)
		ledger created-nt-role "$l" "$name"
		control+=("$arn")
	done
	python3 -c 'import json, sys; n = int(sys.argv[1]); print(json.dumps({"control": sys.argv[2:2 + n], "refuse": sys.argv[2 + n:]}))' \
		"${#control[@]}" "${control[@]}" "${refuse[@]}" | gh secret set "$NT_SECRET" --repo "$repo"
	ledger gh-secret - "$repo" "$NT_SECRET"
	if ! gh api "repos/$repo/branches/$branch" --silent 2>/dev/null; then
		main_sha=$(gh api "repos/$repo/commits/main" --jq .sha)
		gh api "repos/$repo/git/refs" -f ref="$REHEARSAL_REF" -f sha="$main_sha" --silent
		ledger gh-branch - "$repo" "$branch"
	fi
	sleep 15 # IAM: a new role's trust takes a few seconds to reach STS

	local ref want run jobs
	for ref in "$branch" main; do
		run=$(nt_dispatch "$repo" "$ref") || { record 6 - FAIL "$NT_WORKFLOW on $ref: $run"; continue; }
		jobs=$(gh run view "$run" --repo "$repo" --json jobs --jq '.jobs[] | "\(.name)=\(.conclusion)"' | sort | paste -sd' ')
		[ "$ref" = main ] && want="in-environment=failure no-environment=success" || want="in-environment=success no-environment=success"
		if [ "$jobs" = "$want" ]; then record 6 - PASS "dispatched on $ref (run $run): $jobs"
		else record 6 - FAIL "dispatched on $ref (run $run): $jobs, wanted $want"; fi
	done
	record 6 - NOTE "a pull_request token is not exercised: no dispatch can mint one"
	rm -f "$TMPDIR"/nt-trust-*.json
}

# nt_dispatch REPO REF: dispatch the negative-trust workflow on REF, wait for it, print its run id.
nt_dispatch() {
	local repo=$1 ref=$2 t run="" _
	t=$(date -u +%FT%TZ)
	gh workflow run "$NT_WORKFLOW" --repo "$repo" --ref "$ref" -f environment="$REHEARSAL_GH_ENV" >/dev/null 2>&1 ||
		{ echo "dispatch refused"; return 1; }
	for _ in $(seq 1 30); do
		sleep 5
		run=$(gh run list --repo "$repo" --workflow "$NT_WORKFLOW" --branch "$ref" --event workflow_dispatch --limit 5 \
			--json databaseId,createdAt --jq "[.[] | select(.createdAt >= \"$t\")] | last | .databaseId // empty")
		[ -z "$run" ] || break
	done
	[ -n "$run" ] || { echo "no run appeared in 150 s"; return 1; }
	gh run watch "$run" --repo "$repo" --interval 10 >/dev/null 2>&1 || true
	echo "$run"
}

# gh_sweep: the repository secret and branch check 6 made, whatever stopped the run.
gh_sweep() {
	local repo n
	while IFS=$'\t' read -r repo n; do
		[ -n "$repo" ] || continue
		td - "delete $repo's secret $n" gh secret delete "$n" --repo "$repo"
	done < <(rows gh-secret -)
	while IFS=$'\t' read -r repo n; do
		[ -n "$repo" ] || continue
		td - "delete $repo's branch $n" gh api -X DELETE "repos/$repo/git/refs/heads/$n" --silent
	done < <(rows gh-branch -)
}

# --- Teardown ----------------------------------------------------------------------------------------------------------

# td LABEL WHAT CMD...: one teardown action; a failure is recorded and the teardown goes on.
td() {
	local l=$1 what=$2
	shift 2
	echo "== $(date -u +%H:%M:%SZ) [$l] $what" >> "$RUN/steps/teardown.log"
	if "$@" >> "$RUN/steps/teardown.log" 2>&1; then
		record teardown "$l" PASS "$what"
	else
		TEARDOWN_FAILED=1
		record teardown "$l" FAIL "$what (steps/teardown.log)"
	fi
}

# rows KIND LABEL: the ledger's fields after the label, tab-separated, oldest first.
rows() { awk -F'\t' -v k="$1" -v l="$2" 'BEGIN {OFS = "\t"} $1 == k && $2 == l {$1 = $2 = ""; sub(/^\t\t/, ""); print}' "$RUN/ledger.tsv"; }

# protected ROOT: the addresses of ROOT's resources with prevent_destroy.
protected() {
	awk '/^resource "/ {gsub(/"/, ""); a = $2 "." $3} /prevent_destroy *= *true/ {print a}' "$1"/*.tf
}

# destroy_root LABEL ROOTKEY ROOT WS VARS...: destroy one workspace, check its state is empty, delete the workspace.
# Resources with prevent_destroy are removed from state first; their ids go to the ledger for deletion by hand.
destroy_root() {
	local l=$1 key=$2 root=$3 ws=$4 a id n state
	shift 4
	tf_init "$l" "$key" "$root" || { TEARDOWN_FAILED=1; record teardown "$l" FAIL "init ${root#"$REPO_ROOT"/}"; return 0; }
	tf "$l" "$key" "$root" workspace select "$ws" >/dev/null 2>&1 || { echo "   ${root#"$REPO_ROOT"/} has no workspace $ws"; return 0; }
	state=$TMPDIR/destroy-state.json
	tf "$l" "$key" "$root" show -json > "$state" 2>/dev/null || true
	for a in $(protected "$root"); do
		id=$(py stateattr "$state" "$a" id 2>/dev/null || true)
		[ -n "$id" ] || continue
		ledger protected "$l" "$a" "$id"
		td "$l" "state rm $a ($id), which has prevent_destroy" tf "$l" "$key" "$root" state rm "$a"
	done
	rm -f "$state"
	run_logged "$l-destroy-$key-$ws" tf "$l" "$key" "$root" destroy -auto-approve -input=false "$@"
	if [ "$RC" = 0 ]; then record teardown "$l" PASS "destroyed ${root#"$REPO_ROOT"/} workspace $ws"
	else TEARDOWN_FAILED=1; show_tail; record teardown "$l" FAIL "destroy ${root#"$REPO_ROOT"/} workspace $ws exit $RC"; fi
	n=$(tf "$l" "$key" "$root" state list 2>/dev/null | wc -l)
	if [ "$n" = 0 ]; then record 4-destroy "$l" PASS "${root#"$REPO_ROOT"/} $ws: state lists 0 resources"
	else
		TEARDOWN_FAILED=1; record 4-destroy "$l" FAIL "${root#"$REPO_ROOT"/} $ws: state still lists $n"
		ROOTS_LEFT[$l]+=" ${root#"$REPO_ROOT"/}:$ws"
		# The workspace is kept: its state is what a second teardown destroys from.
		return 0
	fi
	if [ "$ws" != default ]; then
		tf "$l" "$key" "$root" workspace select default >/dev/null
		td "$l" "delete workspace $ws of ${root#"$REPO_ROOT"/}" tf "$l" "$key" "$root" workspace delete "$ws"
	fi
}

# delete_protected LABEL ADDRESS_PREFIX: delete by hand what destroy_root took out of state.
delete_protected() {
	local l=$1 a id
	while IFS=$'\t' read -r a id; do
		case "$a" in
		aws_ebs_volume.*)
			# shellcheck disable=SC2016 # expanded by the child shell
			td "$l" "delete volume $id" bash -c 'aws --region "$1" ec2 wait volume-available --volume-ids "$2" && aws --region "$1" ec2 delete-volume --volume-id "$2"' _ "$REGION" "$id" ;;
		aws_s3_bucket.*) td "$l" "empty and delete bucket $id" empty_and_delete_bucket "$id" ;;
		*) TEARDOWN_FAILED=1; record teardown "$l" FAIL "no rule to delete $a ($id); delete it by hand" ;;
		esac
	done < <(rows protected "$l")
}

has_root() { rows root "$1" | awk -F'\t' -v k="$2" '$1 == k' | grep -q .; }
root_ws() { rows root "$1" | awk -F'\t' -v k="$2" '$1 == k {print $2}' | sort -u; }

teardown_account() {
	local l=$1 n v kind ws id alias stack
	use_account "$l"
	stack=${A_STACK[$l]:-}
	say "teardown $l (${A_ACCT[$l]})"
	# The stand-in SCP first, so nothing below is refused by it.
	for id in $(rows boundary-deny "$l"); do td "$l" "remove the boundary deny from $id" aws iam delete-role-policy --role-name "$id" --policy-name "$BOUNDARY_DENY"; done

	# 1. The hostname CNAMEs, gone at a public resolver before any load balancer goes.
	while IFS=$'\t' read -r n kind v; do
		[ "$kind" = host ] || continue
		dns_remove "$l" "$n" "$v"
		if dns_gone "$n"; then record teardown "$l" PASS "$n no longer resolves"
		else TEARDOWN_FAILED=1; record teardown "$l" FAIL "$n still resolves after 10 minutes"; fi
	done < <(rows dns "$l")

	# 2. Steps 6 and 5, when they ran in this account.
	if has_root "$l" custodial; then
		local -a kv=()
		mapfile -t kv < <(kms_vars "$l")
		for ws in $(root_ws "$l" custodial); do
			destroy_root "$l" custodial "$KMS_ROOT" "$ws" "${kv[@]}"
		done
	fi
	if has_root "$l" backup; then
		scp_args "$l" "$BACKUP_ROOT"
		for ws in $(root_ws "$l" backup); do
			destroy_root "$l" backup "$BACKUP_ROOT" "$ws" -var stack="$ws" -var region="$REGION" "${SCP_ARGS[@]}"
		done
	fi

	# 3. The agent roots.
	if has_root "$l" agent; then
		scp_args "$l" "$AGENT_ROOT"
		for ws in $(root_ws "$l" agent); do
			destroy_root "$l" agent "$AGENT_ROOT" "$ws" -var stack="$stack" -var region="$REGION" \
				-var e2b_name="$(e2b_name "$stack")" -var agent_hostname="$AGENT_HOST" -var gateway_hostname="$GATEWAY_HOST" \
				"${SCP_ARGS[@]}"
		done
	fi
	delete_protected "$l"

	# 4. The validation CNAMEs, last of the DNS.
	while IFS=$'\t' read -r n kind v; do
		[ "$kind" = validation ] && dns_remove "$l" "$n" "$v"
	done < <(rows dns "$l")

	# 5. The env parameters the deploy scripts write outside any state.
	for n in $(rows param "$l"); do
		# shellcheck disable=SC2016 # expanded by the child shell
		td "$l" "delete parameter $n" bash -c 'aws --region "$1" ssm delete-parameter --name "$2" 2>&1 | grep -v ParameterNotFound; exit 0' _ "$REGION" "$n"
	done

	# 6. Every E2B workspace; the team-key parameters go with their stacks.
	if has_root "$l" e2b; then
		tf_init "$l" e2b "$E2B_ROOT" || true
		for ws in $(tf "$l" e2b "$E2B_ROOT" workspace list 2>/dev/null | tr -d '* '); do
			local s
			s=$([ "$ws" = default ] && echo develop || echo "$ws")
			local -a vf=()
			[ "$s" != production ] || vf=(-var-file=production.tfvars)
			destroy_root "$l" e2b "$E2B_ROOT" "$ws" "${vf[@]}" -var stack="$s" -var region="$REGION"
			n=/$(e2b_name "$s")/team-api-key
			if aws --region "$REGION" ssm get-parameter --name "$n" >/dev/null 2>&1; then
				TEARDOWN_FAILED=1
				record teardown "$l" FAIL "$n outlived its stack"
			fi
		done
	fi

	# 7. The CI roles, then a provider made by hand.
	if has_root "$l" ci-role; then
		scp_args "$l" "$CI_ROOT"
		local -a cv=(-var state_bucket="${A_BUCKET[$l]}" -var region="$REGION" -var "stacks=[\"$stack\"]" -var "$(alpha_var)")
		[ -z "$(rows created-oidc "$l")" ] || cv+=(-var create_github_oidc_provider=false)
		destroy_root "$l" ci-role "$CI_ROOT" default "${cv[@]}" "${SCP_ARGS[@]}"
	fi
	for id in $(rows created-oidc "$l"); do td "$l" "delete the hand-made OIDC provider" aws iam delete-open-id-connect-provider --open-id-connect-provider-arn "$id"; done
	for id in $(rows created-nt-role "$l"); do td "$l" "delete the negative-trust control role $id" aws iam delete-role --role-name "$id"; done
	for id in $(rows created-old-key "$l"); do td "$l" "schedule the stand-in old key's deletion" aws --region "$REGION" kms schedule-key-deletion --key-id "$id" --pending-window-in-days 7; done

	# 8. Step 0's baseline, only what this run created.
	for id in $(rows created-trail "$l"); do td "$l" "delete trail $id" aws --region "$REGION" cloudtrail delete-trail --name "$id"; done
	for id in $(rows created-trail-bucket "$l"); do td "$l" "empty and delete trail bucket $id" empty_and_delete_bucket "$id"; done
	for id in $(rows created-guardduty "$l"); do td "$l" "delete GuardDuty detector $id" aws --region "$REGION" guardduty delete-detector --detector-id "$id"; done
	for id in $(rows created-analyzer "$l"); do td "$l" "delete analyzer $id" aws --region "$REGION" accessanalyzer delete-analyzer --analyzer-name "$id"; done
	for id in $(rows created-monitor "$l"); do td "$l" "delete anomaly monitor" aws --region us-east-1 ce delete-anomaly-monitor --monitor-arn "$id"; done

	for id in $(rows created-boundary "$l"); do td "$l" "delete the stand-in boundary policy" aws iam delete-policy --policy-arn "$id"; done

	# 9. Step 0's state: the bucket with every version, then the key (7 days) and its alias. Never while a root's
	# state still lists resources: the bucket holds that state and the key decrypts it, and without both the only way
	# to remove what is left is by hand. A second teardown of the same run (TEARDOWN_RUN) destroys from them.
	if [ -n "${ROOTS_LEFT[$l]:-}" ]; then
		TEARDOWN_FAILED=1
		record teardown "$l" FAIL "kept the state bucket and its key: still in state:${ROOTS_LEFT[$l]}; run TEARDOWN_RUN=$RUN again once the cause is fixed"
		return 0
	fi
	for id in $(rows created-state-bucket "$l"); do td "$l" "empty and delete state bucket $id" empty_and_delete_bucket "$id"; done
	while IFS=$'\t' read -r id alias; do
		[ -n "$id" ] || continue
		td "$l" "delete alias $alias" aws --region "$REGION" kms delete-alias --alias-name "$alias"
		td "$l" "schedule state key $id for deletion in 7 days" aws --region "$REGION" kms schedule-key-deletion --key-id "$id" --pending-window-in-days 7
	done < <(rows created-state-key "$l")
}

# dns_sweep: every record this run added and has not yet removed, whatever stopped the run.
dns_sweep() {
	local l n kind v
	while IFS=$'\t' read -r _ l n kind v; do
		dns_remove "$l" "$n" "$v"
	done < <(awk -F'\t' '$1 == "dns"' "$RUN/ledger.tsv")
}

on_exit() {
	local rc=$? i d
	trap - EXIT
	set +e
	IN_TEARDOWN=1
	if [ -z "$RUN" ]; then exit "$rc"; fi
	if [ "$STARTED" = 1 ]; then
		say "teardown (the run's exit so far: $rc)"
		for ((i = ${#ACCOUNTS[@]} - 1; i >= 0; i--)); do teardown_account "${ACCOUNTS[$i]}"; done
		dns_sweep
		gh_sweep
		idc_sweep
		while read -r d; do
			grep -qxF "$d" "$RUN/dot-terraform-before" || { rm -rf "$d"; echo "removed $d"; }
		done < <(find "$REPO_ROOT" -path "$REPO_ROOT/.git" -prune -o -type d -name .terraform -print)
		for i in "${ACCOUNTS[@]}"; do check_empty "$i" after; done
	fi
	rm -rf "$RUN/tmp" "$RUN/plugin-cache" "$RUN/tfdata"
	[ -z "${PLUGIN_SOCKETS:-}" ] || rm -rf "${PLUGIN_SOCKETS:?}"
	echo
	column -t -s $'\t' "${SUMMARY:-/dev/null}" 2>/dev/null | sed 's/^/   /' | cut -c1-220
	echo "run folder: $RUN"
	if [ "$TEARDOWN_FAILED" = 1 ] || [ "$LISTING_FAILED" = 1 ]; then exit 3; fi
	if [ "$FAILED" = 1 ] || [ "$rc" != 0 ]; then
		[ "$rc" = 2 ] && [ "$STARTED" = 0 ] && exit 2
		exit 1
	fi
	local skips
	skips=$(awk -F'\t' '$3 == "SKIP" {print $1 "[" $2 "]"}' "${SUMMARY:-/dev/null}" 2>/dev/null | sort -u | tr '\n' ' ')
	if [ -n "$skips" ]; then
		echo "verdict: PARTIAL. Every check that ran passed, but these were skipped: $skips"
		echo "         This run does not count toward two clean runs."
		exit 4
	fi
	echo "verdict: CLEAN. Every check ran and passed."
	exit 0
}

main() {
	trap on_exit EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM
	trap 'exit 129' HUP
	preflight
	if [ -n "${TEARDOWN_RUN:-}" ]; then
		STARTED=1 FAILED=1
		record teardown - NOTE "a teardown of a run that was killed before its own; the run does not count"
		say "tearing down $RUN from its ledger"
		exit 0
	fi
	local l
	for l in "${ACCOUNTS[@]}"; do check_empty "$l" before; done
	STARTED=1
	if [ "${SCP_TEST:-}" = 1 ]; then for l in nonprod prod; do boundary_setup "$l"; done; fi
	workload nonprod
	workload prod
	for l in "${ACCOUNTS[@]}"; do
		case "$l" in nonprod | prod) ;; *) step0 "$l" ;; esac
	done
	step5
	step6
	check6
	# Step 7 is optional in the packet, so it never makes a run partial.
	record step7 - NOTE "step 7 (the web app, optional) has its own apply, smoke and destroy in step7-web-app.sh; this script does not drive it"
	say "every check ran; tearing down"
}

main "$@"
