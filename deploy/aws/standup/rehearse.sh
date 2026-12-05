#!/usr/bin/env bash
# Rehearses the AWS stand-up packet (docs/aws-org-standup.md) end to end in empty member accounts, then tears
# everything down and proves each account empty again.
#
# Every action is the packet's own: each runs one of the doc's ```sh blocks (doc-blocks.py), with its <placeholders>
# filled and nothing else, at a terminal in the person's own shell (operator-shell.py), which types "yes" where a step
# script asks for it. This script adds only what no operator runs: the checks between blocks, the people the packet
# names who are not the administrator (the DNS admin, an old key's owner), the ledger and the teardown. Anything it
# would need to do that the doc does not say is a gap in the doc, fixed there.
#
# Order, as the checklist gives it: in the non-production account, then the production one, step 0 (each block twice:
# the second run creates nothing), step 1 (the production gate read before production's), step 2 with its template,
# contract suite and image, step 3 with the DNS admin's records and the engineer's deploy; then step 0 and step 5 in
# the backup account, step 0 and step 6 in the keys account (the alarm, the overlap, the dry run), and step 7 in the
# non-production account with both of its key grants, and step 8 (Currentbot) in the production account. Between
# them: the permission checks and, in the non-production account, a host replacement with its drift re-plan.
# Teardown runs on every exit, in reverse, and removes only what
# the run's ledger says it made.
#
# Checks (the numbering is the packet review's): 1 empty before step 0, 2 tool versions, 3 quotas from the plan,
# 4 plan exit codes, add counts against expected-adds.tsv, zero-change re-apply and empty state after destroy,
# 5 Access Analyzer lint of every rendered policy, 6 negative trust (from a workflow run), 7 simulated permissions,
# 8 the E2B-state deny, 9 host hardening, 10 clean checkout and no plan file, 11 the backup (step 5), 12 the custodial
# rewrap and alarm (step 6), 13 empty after teardown, 14 drift after a host replacement, 16 Currentbot's recoveries
# (a killed container, a two-minute egress cut), its volume across a forced host replacement, and its ledger and
# session rows restored from a snapshot onto the replaced host, with the daily snapshot policy enabled (step 8).
#
# Inputs, all from the environment:
#   NONPROD_PROFILE, PROD_PROFILE          AWS CLI profiles of the two member accounts. Refused when either is the
#                                          organization's management account, or both name one account.
#   STATE_BUCKET_NONPROD, STATE_BUCKET_PROD          step 0's state bucket in each.
#   ADMIN_ROLE_PATTERNS_NONPROD, ADMIN_ROLE_PATTERNS_PROD   step 0's <admin-role-patterns> in each.
#   REHEARSAL_REPO                         <owner>/<repo>, the repository whose subject step 1 reads and the CI roles trust.
#   REHEARSAL_GH_ENV, REHEARSAL_REF        a throwaway GitHub environment and branch (refs/heads/...) for check 6's
#                                          control role, which no CI role may trust. REHEARSAL_WORKFLOW overrides it.
#   AGENT_HOST_NONPROD, GATEWAY_HOST_NONPROD, AGENT_HOST_PROD, GATEWAY_HOST_PROD   step 3's names.
#   DNS_HOOK                               the DNS admin: an executable called as `$DNS_HOOK add|remove <name> CNAME <value>`.
#   REHEARSAL_DOPPLER_CONFIG               step 3's <config> for the engineer's deploy: throwaway values for every key
#                                          agent.keys and gateway.keys name.
#   KEYS_PROFILE, STATE_BUCKET_KEYS, ADMIN_ROLE_PATTERNS_KEYS          the keys account (step 6), a further account.
#   BACKUP_PROFILE, STATE_BUCKET_BACKUP, ADMIN_ROLE_PATTERNS_BACKUP    the backup account (step 5); the last two only
#                                          when it is a further account.
#   VERCEL_TEAM, VERCEL_PROJECTS           step 6's <vercel-team> and <vercel-projects> (an HCL list, '["<project>"]').
#   REHEARSAL_BACKUP_DOPPLER_CONFIG        step 5's <backup-config> (default rehearsal): throwaway values, never prd.
#   REHEARSAL_WEB_DOPPLER_PROJECT, REHEARSAL_WEB_DOPPLER_CONFIG       step 7's <web-project> and <web-config>: a
#                                          config of throwaway values, never a production one.
#   CURRENTBOT_IMAGE                       step 8's <currentbot-image-digest>: the signed image of the bot,
#                                          ghcr.io/currentai-org/currentbot@sha256:<digest>. Unset, step 8
#                                          applies the stack and checks its alerts but releases nothing, and the
#                                          run is partial.
#   LOG_DIR                                where the run folder goes; outside this checkout.
#   CURRENTBOT_ONLY=1                      step 0 and step 8 in the production account only (the packet's step 8 needs
#                                          nothing from steps 1 to 7). It needs PROD_PROFILE, STATE_BUCKET_PROD,
#                                          ADMIN_ROLE_PATTERNS_PROD and LOG_DIR, and its verdict is
#                                          always PARTIAL: it never counts toward two clean runs.
#   Optional: IAM_PATH (an organization's required role path: <guardrail-args> becomes -var iam_path=IAM_PATH, and
#     check scp reads it on every planned role), ALARM_EMAIL (step 6's <alarm-email>; default empty, no subscriber),
#     ENGINEER_PROFILE_NONPROD/_PROD/_BACKUP (the engineer's <engineer-profile>; default the admin's), REGION (default
#     eu-central-1), SKIP_STEPS (any of 5 6 7 contract drift, which makes the run partial), MIN_AVAILABLE_MB (E2B host
#     MemAvailable floor after boot, default 2048), REHEARSAL_PLUGIN_CACHE (a provider cache shared across runs, also
#     given to the operator's shell as its tofu plugin cache; default one per run, deleted with it).
#   The person's shell: OPERATOR_PATH (default PATH) and OPERATOR_BASH (default the first bash on it). On a Mac,
#     OPERATOR_PATH with /bin and /usr/bin first runs every block under the stock bash 3.2 and BSD tools.
#   Off main's tip, the deploy scripts and step 7 refuse to run. OPERATOR_OFF_MAIN=<reason> gives the person's shell
#     their break-glass variables (AGENT_AWS_DEPLOY_UNMERGED, STORAGE_BACKUP_DEPLOY_UNMERGED, ALLOW_OFF_MAIN), which
#     the packet does not give, so such a run never counts.
#   Optional: IDC_PROFILE, IDC_REGION and IDC_USER_NAME (the Identity Center instance's management profile, its
#     region and a user to assign: checks 7 and 8 then make throwaway permission sets, the engineer's from
#     engineer-policy.sh, and delete every one tagged purpose=rehearsal-idc at teardown),
#     SECOND_PROFILE_NONPROD/_PROD (a non-admin profile for check 8), ENGINEER_ROLE_ARN_NONPROD/_PROD (the
#     engineer's operating role for check 7), EMPTY_ALLOWED_ROLES (roles the empty listing does not count),
#     BACKUP_RUN_TIMEOUT_MIN (check 11's wait for a manifest, default 120).
#   TEARDOWN_RUN=<run folder>: tear down a run that was killed before its own teardown could run (SIGKILL, a host
#     restart), from its ledger, with the same inputs. Nothing is applied, and the run still never counts.
#   HOLD_ON_FAIL=1: a run that fails keeps what it built instead of tearing it down, so it can be resumed (or torn
#     down with TEARDOWN_RUN). A killed run keeps it anyway.
#   RESUME_RUN=<run folder>: continue a run that was held or killed. Each phase the ledger records as passed is
#     skipped; the phase that was interrupted runs again, its plan check accepting what the first attempt applied. A
#     resumed run ends with the usual teardown and never counts toward two clean runs.
#
# The packet uses governance-mode locks only: preflight refuses a compliance-mode lock or an AWS Backup vault lock in
# the roots it applies.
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
WEB_ROOT=$REPO_ROOT/deploy/aws
CURRENTBOT_ROOT=$REPO_ROOT/deploy/aws/currentbot
DOC=$REPO_ROOT/docs/aws-org-standup.md
OPERATOR_PATH=${OPERATOR_PATH:-$PATH}
export REGION=${REGION:-eu-central-1}
MIN_AVAILABLE_MB=${MIN_AVAILABLE_MB:-2048}
SKIP_STEPS=" $(printf '%s' "${SKIP_STEPS:-}" | tr ',' ' ') "
CURRENTBOT_ONLY=${CURRENTBOT_ONLY:-}
case "$CURRENTBOT_ONLY" in "" | 1) ;; *) echo "refused: CURRENTBOT_ONLY is 1 or unset" >&2; exit 2 ;; esac

# shellcheck source=deploy/aws/standup/rehearse-lib.sh
. "$STANDUP/rehearse-lib.sh"
# shellcheck source=deploy/aws/standup/empty-account.sh
. "$STANDUP/empty-account.sh"

declare -A A_PROFILE=() A_ACCT=() A_BUCKET=() A_PATTERNS=() A_STACK=() A_AGENT=() A_GATEWAY=() A_PART=() HOME_OF=()
# ROOTS_LEFT[label]: the roots whose destroy left resources in state, so step 9 keeps that account's state bucket.
declare -A ROOTS_LEFT=()
ACCOUNTS=()
PARALLEL_PIDS=()
STARTED=0 FAILED=0 IN_TEARDOWN=0 TEARDOWN_FAILED=0 LISTING_FAILED=0 RESUMED=""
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
	local -a need=(NONPROD_PROFILE PROD_PROFILE STATE_BUCKET_NONPROD STATE_BUCKET_PROD ADMIN_ROLE_PATTERNS_NONPROD
		ADMIN_ROLE_PATTERNS_PROD REHEARSAL_REPO REHEARSAL_GH_ENV REHEARSAL_REF AGENT_HOST_NONPROD GATEWAY_HOST_NONPROD
		AGENT_HOST_PROD GATEWAY_HOST_PROD DNS_HOOK LOG_DIR REHEARSAL_DOPPLER_CONFIG)
	skipped 5 || need+=(BACKUP_PROFILE)
	skipped 6 || need+=(KEYS_PROFILE VERCEL_TEAM VERCEL_PROJECTS)
	skipped 7 || need+=(REHEARSAL_WEB_DOPPLER_PROJECT REHEARSAL_WEB_DOPPLER_CONFIG)
	if [ -n "$CURRENTBOT_ONLY" ]; then
		need=(PROD_PROFILE STATE_BUCKET_PROD ADMIN_ROLE_PATTERNS_PROD LOG_DIR)
		unset REHEARSAL_DOPPLER_CONFIG
	fi
	for v in "${need[@]}"; do
		[ -n "${!v:-}" ] || missing+=("$v")
	done
	[ ${#missing[@]} = 0 ] || refuse "set ${missing[*]} (the header lists every input)"
	if [ -z "$CURRENTBOT_ONLY" ]; then
		[ -x "$DNS_HOOK" ] || refuse "DNS_HOOK $DNS_HOOK is not an executable"
		# shellcheck disable=SC2153 # an input from the environment, as the header lists
		case "$REHEARSAL_REF" in refs/heads/*) ;; *) refuse "REHEARSAL_REF is refs/heads/<branch>" ;; esac
		case "$REHEARSAL_REPO" in */*) ;; *) refuse "REHEARSAL_REPO is <owner>/<repo>" ;; esac
	fi
	case "${REHEARSAL_WEB_DOPPLER_CONFIG:-}" in prd*) refuse "REHEARSAL_WEB_DOPPLER_CONFIG names a production config" ;; esac
	mkdir -p "$LOG_DIR"
	logdir=$(cd "$LOG_DIR" && pwd -P)
	case "$logdir/" in "$(cd "$REPO_ROOT" && pwd -P)/"*) refuse "LOG_DIR is inside the checkout; check 10 needs the checkout clean" ;; esac
	[ -z "$(git -C "$REPO_ROOT" status --porcelain)" ] || refuse "the checkout has changes; check 10 needs it clean at the start"
	no_compliance_lock

	[ -z "${TEARDOWN_RUN:-}" ] || [ -z "${RESUME_RUN:-}" ] || refuse "set TEARDOWN_RUN or RESUME_RUN, not both"
	if [ -n "${TEARDOWN_RUN:-}" ]; then
		[ -s "$TEARDOWN_RUN/ledger.tsv" ] && [ -f "$TEARDOWN_RUN/dot-terraform-before" ] ||
			refuse "TEARDOWN_RUN $TEARDOWN_RUN holds no ledger.tsv and dot-terraform-before"
		RUN=$(cd "$TEARDOWN_RUN" && pwd -P)
	elif [ -n "${RESUME_RUN:-}" ]; then
		[ -s "$RESUME_RUN/ledger.tsv" ] && [ -f "$RESUME_RUN/dot-terraform-before" ] ||
			refuse "RESUME_RUN $RESUME_RUN holds no ledger.tsv and dot-terraform-before"
		RUN=$(cd "$RESUME_RUN" && pwd -P) RESUMED=1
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
	if [ -z "${TEARDOWN_RUN:-}" ] && [ -z "$RESUMED" ]; then
		printf 'check\taccount\tresult\tvalue\n' > "$SUMMARY"
		: > "$RUN/ledger.tsv"
		find "$REPO_ROOT" -path "$REPO_ROOT/.git" -prune -o -type d -name .terraform -print > "$RUN/dot-terraform-before"
	fi
	say "run folder $RUN"

	# The provider downloads, plans and temporary files all land here. A teardown reuses the run's own downloads.
	local free_kb
	free_kb=$(df -Pk "$RUN" | awk 'NR == 2 {print $4}')
	[ -n "${TEARDOWN_RUN:-}" ] || [ -n "$RESUMED" ] || [ "$free_kb" -ge $((8 * 1024 * 1024)) ] ||
		refuse "$((free_kb / 1024 / 1024)) GB free on the filesystem holding $RUN; 8 GB needed for the provider cache and plans"

	check_tools

	if [ -n "$CURRENTBOT_ONLY" ]; then
		# The production account alone, with no agent stack: step 8 is all that runs after its step 0.
		add_account prod "$PROD_PROFILE" "$STATE_BUCKET_PROD" "$ADMIN_ROLE_PATTERNS_PROD"
		check_main
		echo "account prod: ${A_ACCT[prod]}"
		return 0
	fi
	add_account nonprod "$NONPROD_PROFILE" "$STATE_BUCKET_NONPROD" "$ADMIN_ROLE_PATTERNS_NONPROD" develop \
		"$AGENT_HOST_NONPROD" "$GATEWAY_HOST_NONPROD"
	add_account prod "$PROD_PROFILE" "$STATE_BUCKET_PROD" "$ADMIN_ROLE_PATTERNS_PROD" production \
		"$AGENT_HOST_PROD" "$GATEWAY_HOST_PROD"
	[ "${A_ACCT[nonprod]}" != "${A_ACCT[prod]}" ] || refuse "NONPROD_PROFILE and PROD_PROFILE name the same account"
	# The packet's account layout (Decide these first, item 1): the keys never share a workload account, and the
	# backups go in their own account or the keys account, never a workload one.
	if ! skipped 5; then
		place backup "$BACKUP_PROFILE"
		case "${HOME_OF[backup]}" in nonprod | prod) refuse "BACKUP_PROFILE is the ${HOME_OF[backup]} account; the packet never puts the backups in a workload account" ;; esac
	fi
	if ! skipped 6; then
		place keys "$KEYS_PROFILE"
		case "${HOME_OF[keys]}" in nonprod | prod) refuse "KEYS_PROFILE is the ${HOME_OF[keys]} account; the packet keeps the keys out of the workload accounts" ;; esac
	fi
	check_doppler_keys
	# A teardown runs from the run's own commit, whatever main has done since; it counts toward nothing.
	[ -n "${TEARDOWN_RUN:-}" ] || check_main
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
	# What Before you start lists, on the PATH the person's shell gets; dig is this script's own (dns_gone).
	local -a need=(python3 git gh jq curl doppler node tofu aws session-manager-plugin)
	for t in "${need[@]}"; do
		PATH=$OPERATOR_PATH command -v "$t" >/dev/null || record 2 - FAIL "$t is not on OPERATOR_PATH"
	done
	command -v dig >/dev/null || record 2 - FAIL "dig is not installed"
	record 2 - PASS "on the person's PATH: ${need[*]}"
	# shellcheck disable=SC2016 # expanded by the person's shell
	v=$(operator_env "${OPERATOR_BASH:-bash}" -c 'echo "$BASH_VERSION $(command -v date) $(command -v base64) $(uname -s)"')
	record 2 - PASS "the person's shell: bash $v"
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

# check_main: the packet says to run from main's tip, and the deploy scripts and step 7 refuse anything else. Off it,
# OPERATOR_OFF_MAIN gives the person's shell their break-glass variables, which the packet does not, so the run
# cannot count.
check_main() {
	git -C "$REPO_ROOT" fetch -q origin main
	if [ "$(git -C "$REPO_ROOT" rev-parse HEAD)" = "$(git -C "$REPO_ROOT" rev-parse origin/main)" ]; then
		[ -z "${OPERATOR_OFF_MAIN:-}" ] || refuse "OPERATOR_OFF_MAIN is set on main's tip; unset it"
		record main - PASS "the checkout is origin/main's tip, $(git -C "$REPO_ROOT" rev-parse --short HEAD)"
	elif [ -n "${OPERATOR_OFF_MAIN:-}" ]; then
		record main - SKIP "off main's tip ($(git -C "$REPO_ROOT" rev-parse --short HEAD)); the person's shell has the deploy scripts' break-glass: $OPERATOR_OFF_MAIN"
	else
		refuse "the checkout is not origin/main's tip, which the packet requires; set OPERATOR_OFF_MAIN=<reason> for a run that will not count"
	fi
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

# --- The person at the terminal --------------------------------------------------------------------------------------

# BLOCK_ENV: variables the next doc_block gives the person's shell beside their own, for the packet's own checks
# (PLAN_JSON, Appendix B). Reset by each doc_block.
BLOCK_ENV=()

# operator_env CMD...: CMD in what a person's own terminal holds: their home, PATH, locale and tool logins, and none
# of this script's variables. The provider cache and the providers' socket directory are host settings for tofu.
operator_env() {
	local v
	local -a e=(HOME="$HOME" USER="${USER:-}" LOGNAME="${LOGNAME:-${USER:-}}" PATH="$OPERATOR_PATH" TERM=xterm-256color
		LANG="${LANG:-C.UTF-8}" TMPDIR="$TMPDIR/op" TF_PLUGIN_CACHE_DIR="$TF_PLUGIN_CACHE_DIR"
		PLUGIN_UNIX_SOCKET_DIR="$PLUGIN_UNIX_SOCKET_DIR")
	for v in AWS_CONFIG_FILE AWS_SHARED_CREDENTIALS_FILE DOCKER_CONFIG GH_TOKEN DOPPLER_TOKEN XDG_CONFIG_HOME OPERATOR_BASH; do
		[ -z "${!v:-}" ] || e+=("$v=${!v}")
	done
	[ -z "${OPERATOR_OFF_MAIN:-}" ] || e+=(AGENT_AWS_DEPLOY_UNMERGED="$OPERATOR_OFF_MAIN"
		STORAGE_BACKUP_DEPLOY_UNMERGED="$OPERATOR_OFF_MAIN" ALLOW_OFF_MAIN=1)
	env -i "${e[@]}" ${BLOCK_ENV[@]+"${BLOCK_ENV[@]}"} "$@"
}

# doc_block MODE LOGNAME SESSION ID K=V...: the packet's block ID, its placeholders filled from K=V, typed into
# SESSION's terminal (MODE run), or run there with no terminal, the packet's way to check a step (MODE check). The
# text as run sits beside the log. Sets RC and LOG as run_logged does.
doc_block() {
	local mode=$1 name=$2 session=$3 id=$4 f
	shift 4
	f=$TMPDIR/blocks/$name
	mkdir -p "$TMPDIR/blocks" "$TMPDIR/op" "$TMPDIR/sessions"
	python3 -c 'import json, sys; print(json.dumps(dict(a.split("=", 1) for a in sys.argv[1:])))' "$@" > "$f.json"
	python3 "$STANDUP/doc-blocks.py" render "$DOC" "$id" "$f.json" > "$f.sh" 2> "$f.err" ||
		record doc "$session" FAIL "$(cat "$f.err")"
	cp "$f.sh" "$RUN/steps/$name.block.sh"
	[ "$mode" = run ] || BLOCK_ENV+=(OPERATOR_CHECK=1)
	run_logged "$name" operator_env python3 "$STANDUP/operator-shell.py" "$TMPDIR/sessions/$session" "$REPO_ROOT" "$f.sh"
	BLOCK_ENV=()
}

# out_text [FILE]: a log as text, without what the terminal added: colour codes, a program's queries to the terminal
# (the GitHub CLI asks for its colours and the cursor), carriage returns.
out_text() {
	tr -d '\r' < "${1:-$LOG}" | sed -E 's/\x1b\][^\x07\x1b]*(\x07|\x1b\\)//g; s/\x1b\[[0-9;?]*[A-Za-z]//g'
}

# guardrails: <guardrail-args> for an organization that requires IAM_PATH on every role.
guardrails() { [ -z "${IAM_PATH:-}" ] || printf -- '-var iam_path=%s' "$IAM_PATH"; }

# vals LABEL: the placeholders every block in LABEL's account fills the same way, one K=V per line.
vals() {
	local l=$1 eng
	eng=ENGINEER_PROFILE_$(upper "$l")
	printf '%s\n' "admin-profile=${A_PROFILE[$l]}" "state-bucket=${A_BUCKET[$l]}" \
		"admin-role-patterns=${A_PATTERNS[$l]}" "region=$REGION" "guardrail-args=$(guardrails)" \
		"engineer-profile=${!eng:-${A_PROFILE[$l]}}"
	# CURRENTBOT_ONLY needs no repository: a block that names one then says "no value for <owner>".
	[ -z "${REHEARSAL_REPO:-}" ] || printf '%s\n' "owner=${REHEARSAL_REPO%%/*}" "repo=${REHEARSAL_REPO#*/}"
	[ -z "${A_STACK[$l]:-}" ] || printf '%s\n' "stack=${A_STACK[$l]}" "agent-host=${A_AGENT[$l]}" \
		"gateway-host=${A_GATEWAY[$l]}" "config=$REHEARSAL_DOPPLER_CONFIG" "instance-id=${INSTANCE[$l]:-}"
}

# --- Steps --------------------------------------------------------------------------------------------------------------

# INSTANCE[label]: the E2B host step 2 printed. SUBJECT: the subject step 1 printed. KEY_ARN: step 6's key.
declare -A INSTANCE=()
SUBJECT="" KEY_ARN=""
KEYS_VALS=()

# variant STEP LABEL: the manifest variant STEP plans in LABEL's account now.
variant() {
	case "$1" in
	step1)
		# shellcheck disable=SC2016 # JMESPath backticks
		[ "$(aws iam list-open-id-connect-providers --query \
			'length(OpenIDConnectProviderList[?ends_with(Arn, `/token.actions.githubusercontent.com`)])' --output text)" = 0 ] &&
			echo default || echo oidc-exists
		;;
	*) echo default ;;
	esac
}

# check_guardrail LABEL STEP ROOT PLAN: with IAM_PATH set, every role the plan creates is under it, which the
# organization's policy requires; a root that takes no path is the packet's stated exception (Decide these first).
check_guardrail() {
	[ -n "${IAM_PATH:-}" ] || return 0
	local l=$1 step=$2 root=$3 plan=$4 off
	if ! root_takes "$root" iam_path; then
		record scp "$l" NOTE "$step: ${root#"$REPO_ROOT"/} takes no iam_path; its roles rely on the alpha-e2b* exemption"
		return 0
	fi
	off=$(py boundary "$plan" - "$IAM_PATH")
	if [ -z "$off" ]; then record scp "$l" PASS "$step: every planned role is under $IAM_PATH"
	else record scp "$l" FAIL "$step: $off"; fi
}

# tofu_step LABEL STEP ROOTKEY ROOT WS QUOTA STACK SESSION ID K=V... [-- CHECK...]: one apply, the packet's block ID,
# between two passes that check it the packet's way (Appendix B): before, a plan with no terminal (exit 3, nothing
# changed); after, a re-run that must print "No changes.". A block that calls a step script is its own check, run
# with no terminal; a block that plans and applies by hand (steps 5 and 6) is checked by CHECK, lib.sh's plan of the
# same root and variables. Checks 3, 4, 5, 10 and the guardrail check run on the first pass. QUOTA: quota or noquota.
tofu_step() {
	local l=$1 step=$2 key=$3 root=$4 ws=$5 quota=$6 stack=$7 session=$8 id=$9 name plan state data var
	shift 9
	local -a kv=() check=()
	while [ $# -gt 0 ] && [ "$1" != -- ]; do kv+=("$1"); shift; done
	[ $# = 0 ] || { shift; check=("$@"); }
	name=$l-$step plan=$TMPDIR/plans/$l-$step.json data=$(tfdata "$l" "$key")
	UNKNOWN_FILE=$TMPDIR/plans/$name.unknown
	ledger root "$l" "$key" "$ws"
	say "$step in $l ($stack): the packet's block $id"
	var=$(variant "$step" "$l")

	if [ ${#check[@]} = 0 ]; then
		BLOCK_ENV=(PLAN_JSON="$plan")
		doc_block check "$name-1-plan" "$session" "$id" "${kv[@]}"
	else
		run_logged "$name-1-plan" env -u APPLY PLAN_JSON="$plan" TF_DATA_DIR="$data" "${check[@]}"
	fi
	if [ "$RC" = 3 ] && [ -s "$plan" ]; then
		record 4-plan "$l" PASS "$step: planned only, exit 3"
	elif [ -n "$RESUMED" ] && [ "$RC" = 0 ] && said_no_changes "$LOG"; then
		# The interrupted attempt applied it all; what is left is its re-run check.
		record 4-plan "$l" NOTE "$step: No changes after the resume; the first attempt applied it"
		rm -f "$plan"
		rerun_check "$l" "$step" "$name" "$session" "$id" "$data" "${kv[@]}" ${check[@]+-- "${check[@]}"}
		return 0
	else
		show_tail
		record 4-plan "$l" FAIL "$step: exit $RC, want 3 with a plan"
	fi
	check_clean "$l" "$step plan"
	if [ -n "$RESUMED" ]; then record 4-adds "$l" NOTE "$step: not counted after a resume (observed $(py creates "$plan"))"
	else check_adds "$l" "$step" "$stack" "$var" "$plan"; fi
	lint_policies "$l" "$step plan" "$plan" plan
	[ "$quota" != quota ] || check_quotas "$l" "$step" "$plan"
	check_guardrail "$l" "$step" "$root" "$plan"
	rm -f "$plan"

	doc_block run "$name-2-apply" "$session" "$id" "${kv[@]}"
	[ "$RC" = 0 ] || { show_tail; record 4-apply "$l" FAIL "$step: block $id exit $RC"; }
	record 4-apply "$l" PASS "$step: block $id applied$(grep -q 'typed yes' "$LOG" && echo ', yes typed at its prompt')"
	check_clean "$l" "$step apply"
	if [ -s "$UNKNOWN_FILE" ]; then
		local -a addrs=()
		mapfile -t addrs < "$UNKNOWN_FILE"
		state=$TMPDIR/plans/$name.state.json
		tf_init "$l" "$key" "$root"
		TF_WORKSPACE=$ws tf "$l" "$key" "$root" show -json > "$state"
		lint_policies "$l" "$step state (policies unknown at plan)" "$state" state "${addrs[@]}"
		rm -f "$state"
	fi

	rerun_check "$l" "$step" "$name" "$session" "$id" "$data" "${kv[@]}" ${check[@]+-- "${check[@]}"}
}

# rerun_check LABEL STEP NAME SESSION ID DATA K=V... [-- CHECK...]: tofu_step's last pass. With no terminal and no
# APPLY, exit 0 means the plan had no changes; any change would exit 3.
rerun_check() {
	local l=$1 step=$2 name=$3 session=$4 id=$5 data=$6
	shift 6
	local -a kv=() check=()
	while [ $# -gt 0 ] && [ "$1" != -- ]; do kv+=("$1"); shift; done
	[ $# = 0 ] || { shift; check=("$@"); }
	if [ ${#check[@]} = 0 ]; then
		doc_block check "$name-3-rerun" "$session" "$id" "${kv[@]}"
	else
		run_logged "$name-3-rerun" env -u APPLY -u PLAN_JSON TF_DATA_DIR="$data" "${check[@]}"
	fi
	if [ "$RC" = 0 ] && said_no_changes "$LOG"; then
		record 4-replan "$l" PASS "$step: re-run exit 0, No changes."
	else
		show_tail
		record 4-replan "$l" FAIL "$step: re-run exit $RC, want 0 and No changes."
	fi
	check_clean "$l" "$step re-run"
}

# step0 LABEL: both of step 0's blocks, twice each. The first run's "created" lines go in the ledger; the second
# creates nothing.
step0() {
	local l=$1 s thing id extra
	local -a v=()
	use_account "$l"
	mapfile -t v < <(vals "$l")
	for s in state baseline; do
		doc_block run "$l-step0-$s-1" "$l-step0" "step0-$s" "${v[@]}"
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
		done < <(out_text | grep '^created ' || true)
		record 0 "$l" PASS "step0-$s: $(out_text | grep -c '^created ' || true) created, $(out_text | grep -c '^skip ' || true) skipped"
		doc_block run "$l-step0-$s-2" "$l-step0" "step0-$s" "${v[@]}"
		if [ "$RC" = 0 ] && ! out_text | grep -q '^created '; then
			record 0-rerun "$l" PASS "step0-$s: second run created nothing"
		else
			show_tail
			record 0-rerun "$l" FAIL "step0-$s: second run exit $RC or created something"
		fi
		check_clean "$l" "step0-$s"
	done
}

# gate LABEL VALS...: the production gate the packet has the administrator read before production's step 1, judged
# by the conditions it states.
gate() {
	local l=$1
	shift
	doc_block run "$l-step1-gate" "$l-step1" step1-gate "$@"
	[ "$RC" = 0 ] || { show_tail; record gate "$l" FAIL "step1-gate exit $RC"; }
	if out_text | python3 -c '
import json, sys
text, objs, i, dec = sys.stdin.read(), [], 0, json.JSONDecoder()
while (i := text.find("{", i)) != -1:
    try:
        o, i = dec.raw_decode(text, i)
        objs.append(o)
    except ValueError:
        i += 1
rules = [o for o in objs if "include" in o]
policies = [o for o in objs if "type" in o and "include" not in o]
ok = any("refs/tags/v*" in (o["include"] or []) and "creation" in o["rules"] for o in rules)
sys.exit(0 if ok and policies == [{"name": "v*", "type": "tag"}] else 1)'; then
		record gate "$l" PASS "a tag ruleset on refs/tags/v* with a creation rule; production admits only tag v*"
	else
		show_tail
		record gate "$l" FAIL "the packet says stop before the production apply: the gate's output does not meet its conditions"
	fi
}

step1() {
	local l=$1 stack=${A_STACK[$1]}
	local -a v=()
	use_account "$l"
	mapfile -t v < <(vals "$l")
	doc_block run "$l-step1-subject" "$l-step1" step1-subject "${v[@]}"
	[ "$RC" = 0 ] || { show_tail; record subject "$l" FAIL "step1-subject exit $RC"; }
	SUBJECT=$(out_text | grep -E '^repo:[^ ]+@[0-9]+/[^ ]+@[0-9]+$' | tail -n 1)
	[ -n "$SUBJECT" ] || { show_tail; record subject "$l" FAIL "step1-subject printed no subject line"; }
	record subject "$l" PASS "$SUBJECT"
	[ -n "$(rows subject - 2>/dev/null)" ] || ledger subject - "$SUBJECT"
	[ "$stack" != production ] || gate "$l" "${v[@]}"
	tofu_step "$l" step1 ci-role "$CI_ROOT" default noquota "$stack" "$l-step1" step1-ci-roles "${v[@]}" "subject=$SUBJECT"
}

# Check 10's forced failure: a step that fails at plan must still leave no plan file and a clean checkout. The
# packet's own block, with an undeclared variable where the organization's arguments go.
forced_failure() {
	local l=$1
	local -a v=()
	use_account "$l"
	mapfile -t v < <(vals "$l")
	BLOCK_ENV=(PLAN_JSON="$TMPDIR/plans/forced.json")
	doc_block check "$l-step1-forced-failure" "$l-step1" step1-ci-roles "${v[@]}" "subject=$SUBJECT" \
		"guardrail-args=-var rehearsal_undeclared_variable=1"
	case "$RC" in
	0 | 3) record 10 "$l" FAIL "the forced failure exited $RC; a bogus -var should fail the plan" ;;
	*) record 10 "$l" PASS "forced failure exited $RC as expected" ;;
	esac
	rm -f "$TMPDIR/plans/forced.json"
	check_clean "$l" "the forced failure"
}

step2() {
	local l=$1 stack=${A_STACK[$1]}
	local -a v=()
	use_account "$l"
	mapfile -t v < <(vals "$l")
	tofu_step "$l" step2 e2b "$E2B_ROOT" "$(e2b_ws "$stack")" quota "$stack" "$l-step2" step2-host "${v[@]}"
	INSTANCE[$l]=$(out_text "$RUN/steps/$l-step2-2-apply.log" | sed -n 's/^instance: \(i-[0-9a-f]*\).*/\1/p' | tail -n 1)
	[ -n "${INSTANCE[$l]}" ] || record 2-host "$l" FAIL "step2-host printed no instance line"
	record 2-host "$l" PASS "instance ${INSTANCE[$l]}"
}

# step2_host_work LABEL: step 2's items 2 and 3. The host-config association has built the template from the signed
# sandbox image step 2 printed, so step2-template must find it already made from that digest.
step2_host_work() {
	local l=$1 image
	local -a v=()
	use_account "$l"
	mapfile -t v < <(vals "$l")
	if skipped contract; then
		record contract "$l" SKIP "SKIP_STEPS names contract"
	else
		image=$(out_text "$RUN/steps/$l-step2-2-apply.log" | sed -n 's/^sandbox image: //p' | tail -n 1)
		[ -n "$image" ] || record template "$l" FAIL "step2-host printed no sandbox image line"
		doc_block run "$l-step2-template" "$l-step2" step2-template "${v[@]}"
		[ "$RC" = 0 ] || { show_tail; record template "$l" FAIL "step2-template exit $RC"; }
		out_text | grep -qF "template hermes is already ${image%%:*}@${image##*@}" ||
			{ show_tail; record template "$l" FAIL "the association did not build the template from $image"; }
		record template "$l" PASS "the host built its template from ${image##*@}"
		doc_block run "$l-step2-contract" "$l-step2" step2-contract "${v[@]}"
		[ "$RC" = 0 ] || { show_tail; record contract "$l" FAIL "step2-contract exit $RC"; }
		record contract "$l" PASS "$(out_text | awk 'match($0, /[0-9]+ passed[^=]*/) {m = substr($0, RSTART, RLENGTH)} END {print m}')"
	fi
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
	# The newest finished run: the 30-minute schedule can have one pending or in progress.
	st=$(aws --region "$REGION" ssm describe-association-executions --association-id "$aid" \
		--query "AssociationExecutions[?Status!='Pending' && Status!='InProgress'] | [0].Status" --output text 2>&1 || true)
	if [ "$st" = Success ]; then record 9-assoc "$l" PASS "$name-host-config newest finished run Success"
	else record 9-assoc "$l" FAIL "$name-host-config newest finished run $st"; fi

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
	local -a vv=()
	use_account "$l"
	mapfile -t vv < <(vals "$l")
	ws=$(agent_ws "$stack")
	tofu_step "$l" step3-cert agent "$AGENT_ROOT" "$ws" noquota "$stack" "$l-step3" step3-cert "${vv[@]}"
	tf_init "$l" agent "$AGENT_ROOT"
	# The DNS admin's part: the validation CNAMEs the cert pass printed.
	while IFS=$'\t' read -r n v; do
		grep -qF "$(printf 'dns\t%s\t%s\t' "$l" "$n")" "$RUN/ledger.tsv" || dns_add "$l" validation "$n" "$v"
	done < <(tf_output "$l" agent "$AGENT_ROOT" "$ws" certificate_validation_records |
		python3 -c 'import json, sys; [print(r["name"] + "\t" + r["value"]) for r in json.load(sys.stdin)]')
	tofu_step "$l" step3-apply agent "$AGENT_ROOT" "$ws" quota "$stack" "$l-step3" step3-apply "${vv[@]}"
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
		if [ "$tries" -ge 60 ]; then
			err=$(tr '\n' ' ' < "$TMPDIR/agent-state.err")
			rm -f "$TMPDIR/agent-state" "$TMPDIR/agent-state.err"
			record 8 "$l" FAIL "$sp cannot read the agent state either, so a refusal would prove nothing: $err"
			return 0
		fi
		sleep 5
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

# deploy LABEL: the engineer's deploy of the agent pair (step 3), from their own terminal.
deploy() {
	local l=$1
	local -a v=()
	use_account "$l"
	mapfile -t v < <(vals "$l")
	doc_block run "$l-step3-deploy" "$l-step3-engineer" step3-deploy "${v[@]}"
	[ "$RC" = 0 ] || { show_tail; record deploy "$l" FAIL "step3-deploy exit $RC"; }
	record deploy "$l" PASS "$(out_text | awk '/healthz serves/ {m = $0} END {print m}')"
	check_clean "$l" deploy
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
	for _ in $(seq 1 120); do
		sleep 10
		new=$(asg_instance "$name")
		[ "$new" = None ] || [ "$new" = "$old" ] || break
	done
	[ "$new" != None ] && [ "$new" != "$old" ] || record 14 "$l" FAIL "no replacement instance in 20 minutes"
	aid=$(aws --region "$REGION" ssm list-associations --association-filter-list key=Name,value="$name-host-config" \
		--query 'Associations[0].AssociationId' --output text)
	# A host that joins the association's targets gets its run recorded against the instance, not as a new
	# association execution, so the new host's own status is the one read. Every status it shows is logged; it must
	# reach Success, and a Failed first run gets the 30-minute schedule's retry, as on a real host.
	st=none seen="" failed=0
	for _ in $(seq 1 240); do
		read -r when st < <(aws --region "$REGION" ssm describe-instance-associations-status --instance-id "$new" \
			--query "InstanceAssociationStatusInfos[?AssociationId=='$aid'] | [0].[ExecutionDate,Status]" \
			--output text 2>/dev/null || echo "0 none")
		if [ "$(date -u -d "$when" +%s 2>/dev/null || echo 0)" -ge "$t" ] && [ "$seen" != "$when $st" ]; then
			seen="$when $st"
			say "check 14: association on $new: $st at $when"
			case "$st" in Success) break ;; Failed) failed=$((failed + 1)); [ "$failed" -lt 2 ] || break ;; esac
		fi
		sleep 10
	done
	say "check 14: $name-host-config runs on $new:"
	aws --region "$REGION" ssm list-command-invocations --instance-id "$new" --details \
		--query "CommandInvocations[?DocumentName=='$name-host-config'].[RequestedDateTime,Status,StatusDetails]" \
		--output text | sed 's/^/   /'
	[ "$st" = Success ] || record 14 "$l" FAIL "the association on $new ended $st"
	[ "$failed" = 0 ] || say "check 14: the first run on $new failed and the scheduled retry succeeded"
	host_checks "$l"
	local -a v=()
	mapfile -t v < <(vals "$l")
	doc_block check "$l-drift-e2b" "$l-step2" step2-host "${v[@]}"
	if [ "$RC" = 0 ] && said_no_changes "$LOG"; then record 14 "$l" PASS "E2B root: No changes after replacing $old with $new"
	else show_tail; record 14 "$l" FAIL "E2B root re-plan exit $RC after the replacement"; fi
	plan=$TMPDIR/plans/$l-drift.json
	BLOCK_ENV=(PLAN_JSON="$plan")
	doc_block check "$l-drift-agent" "$l-step3" step3-apply "${v[@]}"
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

# The values later phases read from earlier ones. A resumed run restores them from state.sh, which each passed
# phase rewrites. -g, because main sources it inside a function. A phase running in one account's background
# shell (in_parallel) writes only that account's values, to state-LABEL.sh, which main reads after the wait.
save_state() {
	if [ -n "${STATE_LABEL:-}" ]; then
		{
			printf 'INSTANCE[%s]=%q\n' "$STATE_LABEL" "${INSTANCE[$STATE_LABEL]:-}"
			[ -z "$SUBJECT" ] || printf 'SUBJECT=%q\n' "$SUBJECT"
		} > "$RUN/state-$STATE_LABEL.sh"
		return 0
	fi
	{
		declare -p INSTANCE SUBJECT KEY_ARN KEYS_VALS
		local v
		for v in $(compgen -v IDC_); do declare -p "$v"; done
	} 2>/dev/null | sed 's/^declare /declare -g /' > "$RUN/state.sh"
}

# load_state: the values every account's background shell saved, on top of state.sh.
load_state() {
	local f
	# shellcheck source=/dev/null # written by save_state
	[ ! -f "$RUN/state.sh" ] || . "$RUN/state.sh"
	# shellcheck source=/dev/null # written by save_state
	for f in "$RUN"/state-*.sh; do [ ! -f "$f" ] || . "$f"; done
}

# in_parallel FUNC LABEL...: FUNC LABEL for each account at once, each in its own background shell with its own
# provider cache (tofu's cache is not safe for two inits at once), then the values each saved. A FAIL in one
# account stops only that shell; the others finish the phase they are in, so no apply is killed holding a state
# lock, and then the run fails into the teardown.
in_parallel() {
	local f=$1 l rc=0
	shift
	PARALLEL_PIDS=()
	for l in "$@"; do
		mkdir -p "$PLUGIN_CACHE/$l"
		cp -al "$PLUGIN_CACHE"/registry.* "$PLUGIN_CACHE/$l/" 2>/dev/null || true
		(
			# Bash runs a trap only after the foreground command returns, so a TERM lets the current apply finish.
			trap - EXIT
			trap 'exit 143' TERM INT HUP
			STATE_LABEL=$l TF_PLUGIN_CACHE_DIR=$PLUGIN_CACHE/$l
			export TF_PLUGIN_CACHE_DIR
			"$f" "$l"
		) &
		PARALLEL_PIDS+=($!)
	done
	for l in "${PARALLEL_PIDS[@]}"; do wait "$l" || rc=1; done
	PARALLEL_PIDS=()
	load_state
	if [ "$rc" != 0 ]; then
		FAILED=1
		exit 1
	fi
}

# phase NAME CMD...: one phase of the run. In a resumed run, a phase the ledger records as passed is skipped.
phase() {
	local n=$1
	shift
	if [ -n "$RESUMED" ] && ledger_has phase-done "$n"; then
		say "resume: $n passed before the resume; skipped"
		return 0
	fi
	"$@"
	ledger phase-done "$n" ok
	save_state
}

# workload LABEL: steps 0 to 3 in one workload account, as the checklist's rows 2 to 6 (step 4 is this again in the
# production account). Both accounts run it at once.
workload() {
	local l=$1
	phase "$l-step0" step0 "$l"
	phase "$l-step1" step1 "$l"
	[ "$l" != nonprod ] || phase "$l-forced-failure" forced_failure "$l"
	phase "$l-step2" step2 "$l"
	phase "$l-host-checks" host_checks "$l"
	phase "$l-imds-2" imds_and_ssh "$l" "after step 2"
	phase "$l-step2-host-work" step2_host_work "$l"
	phase "$l-step3" step3 "$l"
	phase "$l-imds-3" imds_and_ssh "$l" "after step 3"
}

# identity_checks LABEL: checks 7 and 8, one account after the other, since both accounts share check 8's
# Identity Center permission set and its profile file.
identity_checks() {
	local l=$1
	phase "$l-check7" check7 "$l"
	phase "$l-check8" check8 "$l"
}

# workload_deploy LABEL: the engineer's deploy, and in non-production the drift check. Both accounts at once.
workload_deploy() {
	local l=$1
	phase "$l-deploy" deploy "$l"
	[ "$l" != nonprod ] || phase "$l-drift" drift "$l"
}

# Step 5 in the backup account: the packet's hand-run plan and apply (checked with lib.sh's plan of the same root and
# variables), then the engineer's deploy and run, then check 11 and the governance lock.
step5() {
	if skipped 5; then
		record 5 - SKIP "SKIP_STEPS names 5"
		record 11 - SKIP "step 5 did not run"
		return 0
	fi
	local l=${HOME_OF[backup]} ws=rehearsal d bucket eng
	local -a v=()
	use_account "$l"
	eng=ENGINEER_PROFILE_BACKUP
	mapfile -t v < <(vals "$l")
	v+=("backup-profile=${A_PROFILE[$l]}" "backup-state-bucket=${A_BUCKET[$l]}" "backup-stack=$ws"
		"backup-engineer-profile=${!eng:-${A_PROFILE[$l]}}" "backup-config=${REHEARSAL_BACKUP_DOPPLER_CONFIG:-rehearsal}")
	# shellcheck disable=SC2046 # guardrails is zero or two words
	tofu_step "$l" step5 backup "$BACKUP_ROOT" "$ws" quota "$ws" "$l-step5" step5-backup "${v[@]}" -- \
		bash -c "$LIB_DRIVER" lib-driver "$STANDUP" "$BACKUP_ROOT" "$ws" step5 -var stack="$ws" -var region="$REGION" \
		-var object_lock_days=30 $(guardrails)
	tf_init "$l" backup "$BACKUP_ROOT"
	d=$RUN/$l-backup-deploy.json
	tf_output "$l" backup "$BACKUP_ROOT" "$ws" deploy > "$d"
	ledger param "$l" "$(py jget "$d" env_param)"
	bucket=$(py jget "$d" backup_bucket)
	ledger backup-bucket "$l" "$bucket"
	doc_block run "$l-step5-deploy" "$l-step5-engineer" step5-deploy "${v[@]}"
	[ "$RC" = 0 ] || { show_tail; record 11 "$l" FAIL "step5-deploy exit $RC"; }
	local manifest=""
	say "waiting up to ${BACKUP_RUN_TIMEOUT_MIN:-120} minutes for a manifest under snapshots/"
	for _ in $(seq 1 $((${BACKUP_RUN_TIMEOUT_MIN:-120} * 4))); do
		# Every key, across every page, then the first manifest. A JMESPath filter in --query runs once per
		# page, so with more than one page of objects it prints "None" per page and never reads as empty.
		manifest=$(aws --region "$REGION" s3api list-objects-v2 --bucket "$bucket" --prefix snapshots/ \
			--query 'Contents[].Key' --output text 2>/dev/null | tr '\t' '\n' | grep -m 1 '/MANIFEST\.json$' || true)
		[ -z "$manifest" ] || break
		sleep 15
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

# Step 6 in the keys account: the stack's variables file, its plan and apply, the alarm check, the overlap from an old
# key, and the dry run. The old key's owner is played in the non-production account: a stand-in old key whose policy
# carries the statement the packet asks its owner for, and one wrapped blob under it.
step6() {
	local missing=() v
	for v in VERCEL_TEAM VERCEL_PROJECTS; do [ -n "${!v:-}" ] || missing+=("$v"); done
	if skipped 6 || [ ${#missing[@]} != 0 ]; then
		record 6 - SKIP "$(skipped 6 && echo "SKIP_STEPS names 6" || echo "unset: ${missing[*]}")"
		record 12 - SKIP "step 6 did not run"
		return 0
	fi
	local l=${HOME_OF[keys]} ol=nonprod caller ctx old flag topic policy t ts hit="" k out
	local -a vv=()
	use_account "$l"
	caller=$(caller_role_arn)
	ctx=$(custodial_context_key)
	# shellcheck disable=SC2016 # JMESPath backticks
	if [ "$(aws iam list-open-id-connect-providers --query \
		"length(OpenIDConnectProviderList[?ends_with(Arn, \`/oidc.vercel.com/$VERCEL_TEAM\`)])" --output text)" = 0 ]; then
		flag=true
	else
		flag=false
	fi
	mapfile -t vv < <(vals "$l")
	vv+=("keys-profile=${A_PROFILE[$l]}" "keys-state-bucket=${A_BUCKET[$l]}" "keys-vars=$RUN/keys-vars"
		"kms-stack=rehearsal" "kms-workspace=rehearsal" "vercel-team=$VERCEL_TEAM" "vercel-projects=$VERCEL_PROJECTS"
		"vercel-environment=preview" "alarm-email=${ALARM_EMAIL:-}" "create-oidc-provider=$flag")
	KEYS_VALS=("${vv[@]}")
	ledger keys-vars "$l" "$RUN/keys-vars/rehearsal.tfvars"

	doc_block run "$l-step6-vars" "$l-step6" step6-vars "${vv[@]}"
	[ "$RC" = 0 ] || { show_tail; record 6 "$l" FAIL "step6-vars exit $RC"; }
	keys_apply step6
	KEY_ARN=$(tf_output "$l" custodial "$KMS_ROOT" rehearsal key_arn | py jget -)
	topic=$(tf_output "$l" custodial "$KMS_ROOT" rehearsal alarm_topic_arn | py jget -)
	vv+=("key-arn=$KEY_ARN")
	KEYS_VALS+=("key-arn=$KEY_ARN")

	# The alarm check, then the topic's published-message metric within 5 minutes of it.
	t=$(date -u +%s)
	doc_block run "$l-step6-alarm" "$l-step6" step6-alarm "${vv[@]}"
	if [ "$RC" = 0 ] && [ "$(out_text | grep -v '^\[' | tail -n 1)" = Enabled ]; then
		record 12 "$l" PASS "alarm check: scheduled, cancelled, enabled; the key reads Enabled"
	else
		show_tail
		record 12 "$l" FAIL "step6-alarm exit $RC, or the key did not end Enabled"
	fi
	say "check 12: waiting for ${topic##*:} to publish (CloudWatch metrics lag a few minutes)"
	for _ in $(seq 1 40); do
		sleep 15
		# shellcheck disable=SC2016 # JMESPath backticks
		ts=$(aws --region "$REGION" cloudwatch get-metric-statistics --namespace AWS/SNS --metric-name NumberOfMessagesPublished \
			--dimensions Name=TopicName,Value="${topic##*:}" --start-time "$(date -u -d "@$((t - 120))" +%FT%TZ)" \
			--end-time "$(date -u +%FT%TZ)" --period 60 --statistics Sum \
			--query 'Datapoints[?Sum > `0`].Timestamp' --output text)
		for k in $ts; do [ "$(date -u -d "$k" +%s)" -le $((t + 300)) ] && hit=$k; done
		[ -z "$hit" ] || break
	done
	if [ -n "$hit" ]; then record 12 "$l" PASS "the alarm check at $(date -u -d "@$t" +%TZ) reached ${topic##*:} (datapoint $hit)"
	else record 12 "$l" FAIL "no message on ${topic##*:} within 5 minutes of the alarm check"; fi

	# The old key's owner: a key in another account whose policy lets the rewrap caller ReEncryptFrom, and a blob.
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
	record 6 "$ol" NOTE "the old key's owner (played here): $old, its policy letting the rewrap caller ReEncryptFrom"
	use_account "$l"
	record 6 "$l" NOTE "the rewrap caller is this run's admin role, whose own policy allows kms:ReEncryptFrom: the packet's identity-policy item"

	vv+=("old-key-arn=$old" "rewrap-caller-arn=$caller" "rewrap-profile=${A_PROFILE[$l]}" "blob-file=$TMPDIR/blob"
		"owner-id=rehearsal")
	doc_block run "$l-step6-overlap" "$l-step6" step6-overlap "${vv[@]}"
	[ "$RC" = 0 ] || { show_tail; record 6 "$l" FAIL "step6-overlap exit $RC"; }
	keys_apply step6-overlap
	doc_block run "$l-step6-dry-run" "$l-step6" step6-dry-run "${vv[@]}"
	if out_text | grep -q DryRunOperationException; then
		record 12 "$l" PASS "re-encrypt dry run from ${A_ACCT[$ol]}'s key to this account's: DryRunOperationException"
	else
		show_tail
		record 12 "$l" FAIL "step6-dry-run exit $RC without DryRunOperationException"
	fi
	rm -f "$TMPDIR/blob" "$policy"
}

# keys_apply NAME: step6-apply in the keys account, as a tofu_step, checked with lib.sh's plan of the same file.
keys_apply() {
	local l=${HOME_OF[keys]}
	use_account "$l"
	# shellcheck disable=SC2046 # guardrails is zero or two words
	tofu_step "$l" "$1" custodial "$KMS_ROOT" rehearsal noquota rehearsal "$l-$1" step6-apply "${KEYS_VALS[@]}" -- \
		bash -c "$LIB_DRIVER" lib-driver "$STANDUP" "$KMS_ROOT" rehearsal "$1" \
		-var-file="$RUN/keys-vars/rehearsal.tfvars" $(guardrails)
}

# kms_on_host LABEL INSTANCE: whether the web host's own role can encrypt and decrypt under the custodial key, in the
# keys account, with the app's encryption context. Prints the key the decrypt names.
kms_on_host() {
	local script=$TMPDIR/kms-on-host.sh ctx
	ctx=$(custodial_context_key)
	cat > "$script" <<-EOF
		set -e
		ct=\$(aws kms encrypt --region $REGION --key-id $KEY_ARN --plaintext "\$(head -c 32 /dev/urandom | base64)" \
			--encryption-context $ctx=users:rehearsal --query CiphertextBlob --output text)
		aws kms decrypt --region $REGION --ciphertext-blob "\$ct" --encryption-context $ctx=users:rehearsal \
			--query KeyId --output text
	EOF
	ssm_run "$2" "$script" "$TMPDIR/kms-on-host.out" && cat "$TMPDIR/kms-on-host.out"
}

# Step 7 in the non-production account: the apply with the host role's grant, the key policy's grant through step 6
# again, then the engineer's env, release and smoke. Check 15: the host can use the key only once both sides are in.
step7() {
	if skipped 7 || skipped 6; then
		record 7 - SKIP "$(skipped 7 && echo "SKIP_STEPS names 7" || echo "step 6 did not run, and step 7 needs its key")"
		return 0
	fi
	local missing=() v
	for v in REHEARSAL_WEB_DOPPLER_PROJECT REHEARSAL_WEB_DOPPLER_CONFIG; do [ -n "${!v:-}" ] || missing+=("$v"); done
	[ ${#missing[@]} = 0 ] || { record 7 - SKIP "unset: ${missing[*]}"; return 0; }
	local l=nonprod role inst out
	local -a vv=()
	use_account "$l"
	mapfile -t vv < <(vals "$l")
	vv+=("key-arn=$KEY_ARN" "web-args=" "web-project=$REHEARSAL_WEB_DOPPLER_PROJECT" "web-config=$REHEARSAL_WEB_DOPPLER_CONFIG"
		"keys-vars=$RUN/keys-vars" "kms-stack=rehearsal")
	tofu_step "$l" step7 web "$WEB_ROOT" default quota web "$l-step7" step7-apply "${vv[@]}"
	tf_init "$l" web "$WEB_ROOT"
	role=$(tf_output "$l" web "$WEB_ROOT" default host_role_arn | py jget -)
	inst=$(tf_output "$l" web "$WEB_ROOT" default instance_id | py jget -)
	ledger web-key "$l" "$KEY_ARN"
	out=$(kms_on_host "$l" "$inst" 2>&1 || true)
	if [[ "$out" == "$KEY_ARN" ]]; then record 15 "$l" FAIL "the host used the key before the key policy named its role"
	else record 15 "$l" PASS "before the key policy's grant, the host's KMS call is refused"; fi

	vv+=("host-role-arn=$role")
	doc_block run "$l-step7-grant" "$l-step7" step7-grant "${vv[@]}"
	[ "$RC" = 0 ] || { show_tail; record 7 "$l" FAIL "step7-grant exit $RC"; }
	keys_apply step7-grant
	use_account "$l"
	out=$(kms_on_host "$l" "$inst" 2>&1 || true)
	if [[ "$out" == "$KEY_ARN" ]]; then record 15 "$l" PASS "the web host encrypts and decrypts under the keys account's key"
	else record 15 "$l" FAIL "the web host's KMS round trip after both grants: $out"; fi

	# The engineer's config names step 6's key before env, as step 7 says. The key exists only from step 6 of this
	# run, so the role-play writes it into the throwaway config now (names and the ARN only; no secret moves).
	if ! doppler secrets set --project "$REHEARSAL_WEB_DOPPLER_PROJECT" --config "$REHEARSAL_WEB_DOPPLER_CONFIG" --silent \
		"CUSTODIAL_MASTER_KMS_KEYS={\"rehearsal\":\"$KEY_ARN\"}" CUSTODIAL_MASTER_ACTIVE=rehearsal > /dev/null; then
		record 7 "$l" FAIL "could not name step 6's key in $REHEARSAL_WEB_DOPPLER_PROJECT/$REHEARSAL_WEB_DOPPLER_CONFIG"
	fi
	record 7 "$l" NOTE "the engineer's config names step 6's key as kid rehearsal"
	doc_block run "$l-step7-release" "$l-step7-engineer" step7-release "${vv[@]}"
	if [ "$RC" = 0 ] && out_text | grep -q 'SMOKE PASS'; then
		record 7 "$l" PASS "$(out_text | grep -m 1 'healthy on'); SMOKE PASS"
	else
		show_tail
		record 7 "$l" FAIL "step7-release exit $RC, or no SMOKE PASS"
	fi
	check_clean "$l" "step 7"
}

# --- Step 8: Currentbot (check 16) -----------------------------------------------------------------------------------

# on_bot LABEL NAME SCRIPT: SCRIPT (text) on the bot's host over SSM; its output in steps/NAME.log and on stdout.
on_bot() {
	local f=$TMPDIR/$2.sh
	printf '%s\n' "$3" > "$f"
	ssm_run "$(tf_output "$1" currentbot "$CURRENTBOT_ROOT" default instance_id | py jget - prd)" "$f" "$RUN/steps/$2.log"
	local rc=$?
	sed 's/^/   /' "$RUN/steps/$2.log"
	return $rc
}

# The host-side half of check 16's recoveries: after epoch T0, wait up to 6 minutes for the container to be running
# with a settled health verdict (healthy, or Slack refusing the tokens) from a check that started after T0 and after
# the container itself started, then print one line: "back after <seconds>s: <that verdict>". While the gateway
# starts, the check first says "no running gateway process", then "degraded"; those are not settled.
# shellcheck disable=SC2016 # expanded on the host
BOT_BACK='back_after() {
  t0=$1
  for _ in $(seq 1 72); do
    sleep 5
    started=$(docker inspect -f "{{.State.StartedAt}}" currentbot-prd 2>/dev/null) || continue
    [ "$(docker inspect -f "{{.State.Running}}" currentbot-prd)" = true ] || continue
    s=$(date -d "$started" +%s)
    set -- $(docker inspect -f "{{json .State.Health.Log}}" currentbot-prd | python3 -c "import json, sys; l = json.load(sys.stdin) or []; print(l[-1][\"Start\"] if l else \"none\")")
    [ "$1" != none ] || continue
    c=$(date -d "$1" +%s)
    [ "$c" -ge "$t0" ] && [ "$c" -ge "$s" ] || continue
    why=$(docker inspect -f "{{json .State.Health.Log}}" currentbot-prd | python3 -c "import json, sys; print(json.load(sys.stdin)[-1][\"Output\"].strip().splitlines()[0])")
    case "$why" in healthy* | "unhealthy: Slack is not connected") ;; *) continue ;; esac
    echo "back after $(( $(date +%s) - t0 ))s: $why"
    return 0
  done
  echo "not back 6 minutes after $t0"
  return 1
}'

# bot_verdict_ok TEXT: the verdict a release or recovery may end on. Placeholder tokens give "Slack is not connected".
bot_verdict_ok() { [[ "$1" == *": healthy"* || "$1" == *"Slack is not connected"* ]]; }

# wait_for SECONDS COMMAND...: run COMMAND every 15 s until it succeeds, for at most SECONDS.
wait_for() {
	local end=$((SECONDS + $1))
	shift
	until "$@"; do
		[ "$SECONDS" -lt "$end" ] || return 1
		sleep 15
	done
}

# Check 17, the README's Alerts checks on the bot just released: its output reaches the log group, its heartbeat
# reaches CloudWatch, an alarm and a GuardDuty finding each reach the alerts topic, and no failed turn's raw detail
# is in the log group. The service-linked roles are listed first: the recover and reboot actions make CloudWatch
# Events' one, which the teardown leaves (README, Alerts).
# shellcheck disable=SC2329 # the _checks are run by wait_for
bot_alerts() {
	local l=$1 released=${2:-released} bot=currentbot-prd since topic det lines
	local group=/currentbot/prd
	since=$(($(date +%s) - 900))000
	record 17 "$l" NOTE "service-linked roles before the alert checks: $(aws iam list-roles --path-prefix /aws-service-role/ \
		--query 'Roles[].RoleName' --output text | tr '\t' ' ')"
	topic=$(aws --region "$REGION" sns list-topics --query "Topics[?ends_with(TopicArn, ':currentbot-alerts')].TopicArn | [0]" --output text)

	_logged() { [ "$(aws --region "$REGION" logs filter-log-events --log-group-name "$group" --start-time "$since" \
		--max-items 1 --query 'length(events)' --output text 2>/dev/null)" != 0 ]; }
	if [ "$released" != released ]; then record 17 "$l" SKIP "nothing released, so no container writes to $group"
	elif wait_for 300 _logged; then record 17 "$l" PASS "the container's output reaches $group"
	else record 17 "$l" FAIL "nothing in $group five minutes after the release"; fi

	_beat() { [ "$(aws --region "$REGION" cloudwatch get-metric-statistics --namespace Currentbot --metric-name Healthy \
		--dimensions Name=Bot,Value="$bot" --start-time "$(date -u -d '-10 min' +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" \
		--period 60 --statistics Maximum --query 'length(Datapoints)' --output text)" -gt 0 ]; }
	if wait_for 300 _beat; then record 17 "$l" PASS "the heartbeat reaches CloudWatch (Currentbot/Healthy, Bot=$bot)"
	else record 17 "$l" FAIL "no Currentbot/Healthy datapoint for $bot in five minutes"; fi

	# The attached-EBS alarm only notifies; forcing the instance or system check would reboot or recover the host.
	aws --region "$REGION" cloudwatch set-alarm-state --alarm-name "$bot-attached-ebs-check" --state-value ALARM \
		--state-reason "rehearsal: alert path check"
	_alarmed() { aws --region "$REGION" cloudwatch describe-alarm-history --alarm-name "$bot-attached-ebs-check" \
		--history-item-type Action --query 'AlarmHistoryItems[].HistorySummary' --output text |
		grep -q "Successfully executed action $topic"; }
	if wait_for 180 _alarmed; then record 17 "$l" PASS "a forced alarm published to $topic"
	else record 17 "$l" FAIL "the forced $bot-attached-ebs-check alarm did not publish to the alerts topic in three minutes"; fi

	det=$(aws --region "$REGION" guardduty list-detectors --query 'DetectorIds[0]' --output text)
	if [ -z "$det" ] || [ "$det" = None ]; then
		record 17 "$l" SKIP "no GuardDuty detector in $REGION, so the findings rule cannot fire"
	else
		aws --region "$REGION" guardduty create-sample-findings --detector-id "$det" --finding-types 'Backdoor:EC2/C&CActivity.B'
		_found() { [ "$(aws --region "$REGION" cloudwatch get-metric-statistics --namespace AWS/Events --metric-name Invocations \
			--dimensions Name=RuleName,Value=currentbot-guardduty-findings --start-time "$(date -u -d '-20 min' +%FT%TZ)" \
			--end-time "$(date -u +%FT%TZ)" --period 300 --statistics Sum --query 'sum(Datapoints[].Sum)' --output text | awk '{print ($1 > 0)}')" = 1 ]; }
		if wait_for 600 _found; then record 17 "$l" PASS "a sample GuardDuty finding reached the rule that publishes to $topic"
		else record 17 "$l" FAIL "the GuardDuty rule recorded no invocation ten minutes after a sample finding"; fi
	fi

	# A failed turn's detail is summarized before Docker ships it ("<Class>, HTTP <code> (N chars withheld)"). With
	# placeholder tokens no turn runs, so this finds no such line; any it finds must be a summary.
	lines=$(aws --region "$REGION" logs filter-log-events --log-group-name "$group" --start-time "$since" \
		--filter-pattern '"reply sanitized for chat. Detail:"' --query 'events[].message' --output json |
		python3 -c 'import json, sys; m = json.load(sys.stdin) or []; print(len(m), sum("chars withheld)" not in x for x in m))')
	if [ "${lines% *}" = 0 ]; then record 17 "$l" SKIP "no turn ran, so the check is vacuous"
	elif [ "${lines#* }" = 0 ]; then record 17 "$l" PASS "failed-turn lines in $group: ${lines% *}, every one summarized"
	else record 17 "$l" FAIL "failed-turn lines in $group: ${lines% *}, ${lines#* } with the raw detail"; fi
}

# cb_engineer LABEL: the profile step 8's release blocks run as. ENGINEER_PROFILE_<LABEL> when given; otherwise a
# stand-in for the engineer's permission set: a role under IAM_PATH holding engineer-policy.sh's Currentbot policy and
# nothing else, which only the admin's role may assume, with a profile for it in a copy of the AWS config. So the
# release runs on the grant the packet asks the account's administrator for, never on the admin's. Sets CB_ERR.
cb_engineer() {
	local l=$1 eng name=alpha-rehearsal-cb-engineer caller role part acct images d arn who
	eng=ENGINEER_PROFILE_$(upper "$l")
	if [ -n "${!eng:-}" ]; then record 16 "$l" NOTE "the release runs as $eng=${!eng}"; return 0; fi
	part=${A_PART[$l]} acct=${A_ACCT[$l]}
	caller=$(aws sts get-caller-identity --query Arn --output text)
	role=${caller#*:assumed-role/} role=${role%%/*}
	images=$(tf_output "$l" currentbot "$CURRENTBOT_ROOT" default images_bucket | py jget - prd)
	d=$TMPDIR/cb-engineer
	mkdir -p "$d"
	# STATE_BUCKET is exported for every account; empty, the policy is Currentbot's alone.
	STATE_BUCKET='' ACCOUNT=$acct PARTITION=$part REGION=$REGION CURRENTBOT_ENVS=prd CURRENTBOT_IMAGES_BUCKETS=$images \
		bash "$STANDUP/engineer-policy.sh" > "$d/policy.json" || { CB_ERR="engineer-policy.sh"; return 1; }
	python3 - "$part" "$acct" "$role" > "$d/trust.json" <<-'PY'
		import json, sys
		part, acct, role = sys.argv[1:]
		print(json.dumps({"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "sts:AssumeRole",
		    "Principal": {"AWS": f"arn:{part}:iam::{acct}:root"},
		    "Condition": {"ArnLike": {"aws:PrincipalArn": f"arn:{part}:iam::{acct}:role*/{role}"}}}]}))
	PY
	arn=$(aws iam create-role --role-name "$name" --path "${IAM_PATH:-/}" --assume-role-policy-document "file://$d/trust.json" \
		--max-session-duration 3600 --tags Key=purpose,Value=rehearsal-cb-engineer --query Role.Arn --output text) ||
		{ CB_ERR="create-role $name"; return 1; }
	ledger created-cb-engineer "$l" "$name"
	aws iam put-role-policy --role-name "$name" --policy-name engineer --policy-document "file://$d/policy.json" ||
		{ CB_ERR="put-role-policy on $name"; return 1; }
	CB_AWS_CONFIG=$TMPDIR/aws-config-cb
	cat "${AWS_CONFIG_FILE:-$HOME/.aws/config}" > "$CB_AWS_CONFIG"
	printf '\n[profile %s]\nrole_arn = %s\nsource_profile = %s\nregion = %s\n' "$name" "$arn" "${A_PROFILE[$l]}" "$REGION" >> "$CB_AWS_CONFIG"
	export AWS_CONFIG_FILE=$CB_AWS_CONFIG
	# IAM: a new role's trust takes a few seconds to reach STS.
	# shellcheck disable=SC2329 # run by wait_for
	_assumed() { who=$(AWS_PROFILE=$name aws sts get-caller-identity --query Arn --output text 2>/dev/null) && [[ "$who" == *":assumed-role/$name/"* ]]; }
	# IAM is eventually consistent: a role made a few minutes after one of the same name was deleted has taken over
	# two minutes to become assumable.
	wait_for 300 _assumed || { CB_ERR="$name could not be assumed from ${A_PROFILE[$l]} in five minutes"; return 1; }
	printf -v "$eng" '%s' "$name"
	export "${eng?}"
	record 16 "$l" NOTE "the release runs as $name, a stand-in for the engineer's permission set: engineer-policy.sh's Currentbot policy and nothing else"
}

# step8: Currentbot in the production account. The apply between check passes, the engineer's release with placeholder
# tokens, then check 16: a killed container and a two-minute egress cut each come back on their own (the time is
# recorded), a file on the data volume survives a forced replacement of the host, and a volume made from a snapshot
# taken before it holds the same ledger and session rows.
step8() {
	if skipped 8; then record 16 - SKIP "SKIP_STEPS names 8"; return 0; fi
	if [ -n "${CURRENTBOT_IMAGE:-}" ]; then
		PATH=$OPERATOR_PATH command -v docker >/dev/null || { record 16 - FAIL "docker is not on OPERATOR_PATH, and release.sh needs it"; return 0; }
		PATH=$OPERATOR_PATH command -v cosign >/dev/null || { record 16 - FAIL "cosign is not on OPERATOR_PATH, and release.sh verifies the image with it"; return 0; }
	fi
	local l=prod out token line
	local -a vv=() gr=()
	use_account "$l"
	mapfile -t vv < <(vals "$l")
	vv+=("currentbot-source=PLACEHOLDER=1" "currentbot-image-digest=${CURRENTBOT_IMAGE:-}")
	tofu_step "$l" step8 currentbot "$CURRENTBOT_ROOT" default quota currentbot "$l-step8" step8-apply "${vv[@]}"
	tf_init "$l" currentbot "$CURRENTBOT_ROOT"
	# Without an image the stack and its alerts are still checked; the release and check 16's recoveries are not.
	if [ -z "${CURRENTBOT_IMAGE:-}" ]; then
		record 16 "$l" SKIP "CURRENTBOT_IMAGE is unset: the stack is applied and its alerts checked, nothing is released"
		bot_alerts "$l" unreleased
		check_clean "$l" "step 8"
		return 0
	fi

	cb_engineer "$l" || { record 16 "$l" FAIL "the stand-in engineer role: $CB_ERR"; check_clean "$l" "step 8"; return 0; }
	mapfile -t vv < <(vals "$l")
	vv+=("currentbot-source=PLACEHOLDER=1" "currentbot-image-digest=${CURRENTBOT_IMAGE:-}")
	doc_block run "$l-step8-release" "$l-step8-engineer" step8-release "${vv[@]}"
	# release.sh writes the bot's parameters outside any state, so the teardown deletes them by name.
	for n in $(grep -v '^$' "$CURRENTBOT_ROOT/modules/bot/secrets.txt") config; do ledger param "$l" "/currentbot-prd/$n"; done
	line=$(out_text | grep -m 1 'health check:' || true)
	if [ "$RC" = 0 ] || { [ "$RC" = 4 ] && bot_verdict_ok "$line"; }; then record 16 "$l" PASS "release: ${line:-no verdict}"
	else show_tail; record 16 "$l" FAIL "step8-release exit $RC: ${line:-no health verdict}"; fi
	check_clean "$l" "step 8 release"
	bot_alerts "$l"

	# A killed container: systemd's Restart=always.
	if out=$(on_bot "$l" "$l-step8-kill" "$BOT_BACK
t0=\$(date +%s); docker kill currentbot-prd >/dev/null; back_after \$t0") && bot_verdict_ok "$out"; then
		record 16 "$l" PASS "killed container: $(grep -m 1 '^back after' "$RUN/steps/$l-step8-kill.log")"
	else record 16 "$l" FAIL "killed container: $(tail -n 1 "$RUN/steps/$l-step8-kill.log")"; fi

	# Two minutes with every packet from the container dropped, then the drop removed: the heal timer's restarts
	# during the cut are counted, and the container must answer a health check after it.
	if out=$(on_bot "$l" "$l-step8-egress" "$BOT_BACK
iptables -I DOCKER-USER 1 -i docker0 -j DROP
t1=\$(date +%s); sleep 120; iptables -D DOCKER-USER -i docker0 -j DROP; t0=\$(date +%s)
echo \"egress cut \$((t0 - t1))s; heal restarts during it: \$(journalctl -q -u currentbot-prd-heal --since @\$t1 --until @\$t0 | grep -c restarting)\"
journalctl -q -u currentbot-prd-heal --since @\$t1 --until @\$t0 | grep restarting | sed 's/^/  /'
back_after \$t0") && bot_verdict_ok "$out"; then
		record 16 "$l" PASS "egress cut: $(grep -m 1 '^egress cut' "$RUN/steps/$l-step8-egress.log"); after it, $(grep -m 1 '^back after' "$RUN/steps/$l-step8-egress.log")"
	else record 16 "$l" FAIL "egress cut: $(tail -n 1 "$RUN/steps/$l-step8-egress.log")"; fi

	bot_snapshot "$l"

	# The volume across a forced redeploy: the README's -replace, then the engineer's release again.
	token=rehearsal-$RANDOM$RANDOM
	on_bot "$l" "$l-step8-mark" "echo $token > /var/lib/currentbot-prd/data/rehearsal-marker && echo marked" >/dev/null ||
		record 16 "$l" FAIL "could not write the marker on the data volume"
	read -r -a gr <<< "$(guardrails)"
	BLOCK_ENV=(APPLY=1 AWS_PROFILE="${A_PROFILE[$l]}" STATE_BUCKET="${A_BUCKET[$l]}")
	run_logged "$l-step8-replace" operator_env bash "$STANDUP/step8-currentbot.sh" apply '-replace=module.bot["prd"].aws_instance.host' ${gr[@]+"${gr[@]}"}
	BLOCK_ENV=()
	[ "$RC" = 0 ] || { show_tail; record 16 "$l" FAIL "step8 apply -replace exit $RC"; }
	doc_block run "$l-step8-release-2" "$l-step8-engineer" step8-release "${vv[@]}"
	line=$(out_text | grep -m 1 'health check:' || true)
	[ "$RC" = 0 ] || { [ "$RC" = 4 ] && bot_verdict_ok "$line"; } || { show_tail; record 16 "$l" FAIL "release after -replace exit $RC: $line"; }
	if out=$(on_bot "$l" "$l-step8-marker" "cat /var/lib/currentbot-prd/data/rehearsal-marker") && [[ "$out" == *"$token"* ]]; then
		record 16 "$l" PASS "the data volume kept its file across a forced host replacement; release after it: $line"
	else record 16 "$l" FAIL "the marker did not survive the host replacement: $out"; fi
	bot_restore "$l"
	check_clean "$l" "step 8"
}

# The host-side half of check 16's restore. bot_rows ROOT [TOKEN]: with TOKEN, first files a thread under it in the
# guard's ledger (taking the guard's own lock) and adds a session and one message to the session database, each built
# from its table's own columns. Then prints one JSON line: the ledger file's sha256, whether the thread is in it, the
# sha256 of that session's rows (the session and its messages, every column), and the row count of every table.
# ROOT is the volume's mount point. A volume without the session database prints {"error": ...}.
# shellcheck disable=SC2016 # expanded on the host
BOT_ROWS='bot_rows() {
  python3 - "$@" <<"PY"
import base64, fcntl, hashlib, json, os, sqlite3, sys, time
from pathlib import Path
root, token = Path(sys.argv[1]) / "hermes", (sys.argv[2:] or [None])[0]
ledger, db = root / "currentbot-guard" / "ledger.json", root / "state.db"
thread = "https://rehearsal.example/thread/"
CHOWN = os.environ.get("BOT_ROWS_NO_CHOWN") != "1"
if not db.exists():
    print(json.dumps({"error": f"no session database at {db}"}))
    sys.exit(0)

def row(c, table, given):
    # One row of TABLE: GIVEN, and for every other NOT NULL column without a default a value of its declared type.
    cols = {}
    for _, name, typ, notnull, default, pk in c.execute(f"PRAGMA table_info(\"{table}\")"):
        if name in given:
            cols[name] = given[name]
        elif notnull and default is None and not (pk and "INT" in typ.upper()):
            t = typ.upper()
            cols[name] = time.time() if "REAL" in t else 0 if "INT" in t else f"rehearsal-{name}"
    c.execute("INSERT INTO \"" + table + "\" (" + ", ".join(chr(34) + k + chr(34) for k in cols) + ") VALUES (" + ", ".join("?" * len(cols)) + ")",
              list(cols.values()))

def plain(v):
    return {"blob": base64.b64encode(v).decode()} if isinstance(v, bytes) else v

if token:
    ledger.parent.mkdir(parents=True, exist_ok=True)
    with open(ledger.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = json.loads(ledger.read_text()) if ledger.exists() else {}
        data.setdefault("filed", {})[thread + token] = "REH-1"
        tmp = ledger.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1, sort_keys=True))
        os.replace(tmp, ledger)
    if CHOWN:
        for p in (ledger.parent, ledger, ledger.with_suffix(".lock")):
            os.chown(p, 10001, 10001)
    with sqlite3.connect(db) as c:
        row(c, "sessions", {"id": token, "source": "rehearsal", "title": f"rehearsal restore {token}"})
        row(c, "messages", {"session_id": token, "role": "user", "content": f"rehearsal restore {token}"})
    with sqlite3.connect(db) as c:
        c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    os.sync()
with sqlite3.connect(db) as c:
    c.row_factory = sqlite3.Row
    tables = {t: c.execute(f"SELECT count(*) FROM \"{t}\"").fetchone()[0]
              for (t,) in c.execute("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name", ("table",))}
    mark = c.execute("SELECT id FROM sessions WHERE source = ? ORDER BY started_at DESC LIMIT 1", ("rehearsal",)).fetchone()
    sid = mark["id"] if mark else None
    session = [{k: plain(r[k]) for k in r.keys()} for r in c.execute("SELECT * FROM sessions WHERE id = ?", (sid,))]
    messages = [{k: plain(r[k]) for k in r.keys()} for r in c.execute("SELECT * FROM messages WHERE session_id = ? ORDER BY id", (sid,))]
text = ledger.read_bytes() if ledger.exists() else b""
filed = json.loads(text or b"{}").get("filed", {})
print(json.dumps({"ledger_sha256": hashlib.sha256(text).hexdigest(), "ledger_has_thread": bool(sid) and thread + sid in filed,
                  "session": sid, "session_rows_sha256": hashlib.sha256(json.dumps([session, messages], sort_keys=True).encode()).hexdigest(),
                  "session_rows": [len(session), len(messages)], "tables": tables}, sort_keys=True))
PY
}'

# bot_snapshot LABEL: the first half of check 16's restore, before the host is replaced. Rows go into the ledger and
# the session database, then a snapshot of the data volume is taken and the rows as they stand are kept in
# BOT_ROWS_BEFORE. DLM's own first snapshot is a day away, so the run takes one by hand; the policy that takes the
# daily ones is checked enabled and aimed at this volume.
bot_snapshot() {
	local l=$1 vol pol st tags out
	BOT_SNAP="" BOT_ROWS_BEFORE=""
	vol=$(tf_output "$l" currentbot "$CURRENTBOT_ROOT" default data_volume_id | py jget - prd)
	pol=$(tf_output "$l" currentbot "$CURRENTBOT_ROOT" default snapshot_policy_id | py jget - prd)
	# shellcheck disable=SC2016 # a JMESPath literal, not a shell expansion
	read -r st tags < <(aws --region "$REGION" dlm get-lifecycle-policy --policy-id "$pol" \
		--query '[Policy.State, join(`=`, [Policy.PolicyDetails.TargetTags[0].Key, Policy.PolicyDetails.TargetTags[0].Value])]' --output text)
	if [ "$st" = ENABLED ] && [ "$(aws --region "$REGION" ec2 describe-volumes --volume-ids "$vol" \
		--query "length(Volumes[0].Tags[?Key=='${tags%%=*}' && Value=='${tags#*=}'])" --output text)" = 1 ]; then
		record 16 "$l" PASS "the daily snapshot policy $pol is ENABLED and targets $vol by $tags"
	else record 16 "$l" FAIL "the daily snapshot policy $pol is ${st:-unreadable}, target ${tags:-none}, and $vol does not carry it"; fi

	if ! out=$(on_bot "$l" "$l-step8-rows" "$BOT_ROWS
bot_rows /var/lib/currentbot-prd/data rehearsal-$RANDOM$RANDOM") || [[ "$out" != *'"session_rows": [1, 1]'* ]]; then
		record 16 "$l" FAIL "could not write rows to restore: $(tail -n 1 "$RUN/steps/$l-step8-rows.log")"
		return 0
	fi
	BOT_ROWS_BEFORE=$(grep -m 1 '^ *{' <<< "$out" | sed 's/^ *//')
	BOT_SNAP=$(aws --region "$REGION" ec2 create-snapshot --volume-id "$vol" --description "rehearsal: check 16's restore" \
		--tag-specifications "ResourceType=snapshot,Tags=[{Key=project,Value=currentbot},{Key=purpose,Value=rehearsal}]" \
		--query SnapshotId --output text) || { record 16 "$l" FAIL "create-snapshot of $vol"; BOT_SNAP=""; return 0; }
	ledger created-snapshot "$l" "$BOT_SNAP"
	aws --region "$REGION" ec2 wait snapshot-completed --snapshot-ids "$BOT_SNAP" ||
		record 16 "$l" FAIL "snapshot $BOT_SNAP of $vol did not complete"
}

# bot_restore LABEL: the second half, on the replaced host. A volume made from the snapshot is attached beside the
# data volume, mounted, and must hold the same ledger and the same session rows; then it is detached and deleted.
bot_restore() {
	local l=$1 iid az rvol out after
	[ -n "${BOT_SNAP:-}" ] && [ -n "${BOT_ROWS_BEFORE:-}" ] || { record 16 "$l" FAIL "no snapshot to restore"; return 0; }
	iid=$(tf_output "$l" currentbot "$CURRENTBOT_ROOT" default instance_id | py jget - prd)
	az=$(aws --region "$REGION" ec2 describe-instances --instance-ids "$iid" --query 'Reservations[0].Instances[0].Placement.AvailabilityZone' --output text)
	rvol=$(aws --region "$REGION" ec2 create-volume --snapshot-id "$BOT_SNAP" --availability-zone "$az" --volume-type gp3 \
		--tag-specifications "ResourceType=volume,Tags=[{Key=project,Value=currentbot},{Key=purpose,Value=rehearsal}]" \
		--query VolumeId --output text) || { record 16 "$l" FAIL "create-volume from $BOT_SNAP"; return 0; }
	ledger created-volume "$l" "$rvol"
	if ! { aws --region "$REGION" ec2 wait volume-available --volume-ids "$rvol" &&
		aws --region "$REGION" ec2 attach-volume --volume-id "$rvol" --instance-id "$iid" --device /dev/sdg >/dev/null &&
		aws --region "$REGION" ec2 wait volume-in-use --volume-ids "$rvol" --filters Name=attachment.status,Values=attached; }; then
		record 16 "$l" FAIL "could not attach $rvol to $iid"
		return 0
	fi
	# Nitro names the device by the volume id without its dash. Mounted read-write so ext4 replays its journal, as
	# the bot's own mount of a restored volume would.
	out=$(on_bot "$l" "$l-step8-restore" "$BOT_ROWS
dev=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${rvol/-/}
for _ in \$(seq 1 24); do [ -e \$dev ] && break; sleep 5; done
mkdir -p /mnt/rehearsal-restore && mount \$dev /mnt/rehearsal-restore && bot_rows /mnt/rehearsal-restore
rc=\$?; umount /mnt/rehearsal-restore; rmdir /mnt/rehearsal-restore; exit \$rc") || true
	after=$(grep -m 1 '^ *{' <<< "$out" | sed 's/^ *//')
	if [ -n "$after" ] && [ "$after" = "$BOT_ROWS_BEFORE" ] && [[ "$after" == *'"ledger_has_thread": true'* ]] &&
		[[ "$after" == *'"session_rows": [1, 1]'* ]]; then
		record 16 "$l" PASS "a volume made from snapshot $BOT_SNAP, on the replaced host, holds the same ledger, the same session and message rows, column for column, and the same row counts: $after"
	else record 16 "$l" FAIL "the restored volume's rows differ: before $BOT_ROWS_BEFORE, after ${after:-nothing}"; fi
	if ! { aws --region "$REGION" ec2 detach-volume --volume-id "$rvol" >/dev/null &&
		aws --region "$REGION" ec2 wait volume-available --volume-ids "$rvol" &&
		aws --region "$REGION" ec2 delete-volume --volume-id "$rvol"; }; then
		record 16 "$l" FAIL "could not detach and delete $rvol; the teardown tries again"
	fi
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
		keys+=" $(state_key "$BACKUP_ROOT" rehearsal)"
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
	local repo=$REHEARSAL_REPO branch=${REHEARSAL_REF#refs/heads/} l name arn trust main_sha out
	if skipped 6; then record 6 - SKIP "SKIP_STEPS names 6"; return 0; fi
	if [ "$branch" = "$REHEARSAL_REF" ]; then record 6 - SKIP "REHEARSAL_REF is a tag; the check dispatches on a branch"; return 0; fi
	# A dead GitHub login on the host is no finding about the packet: hold up to two hours for it before the check.
	local tries=0
	until gh api user --silent 2>/dev/null; do
		[ $((tries += 1)) -le 24 ] || { record 6 - FAIL "host: the GitHub CLI's login stayed dead for two hours (not the code)"; return 0; }
		[ "$tries" -gt 1 ] || say "check 6: the GitHub CLI cannot reach GitHub; holding up to two hours for a new login"
		sleep 300
	done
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
		python3 - "${A_PART[$l]}" "${A_ACCT[$l]}" "$SUBJECT:environment:$REHEARSAL_GH_ENV" \
			"$repo/.github/workflows/$NT_WORKFLOW@$REHEARSAL_REF" > "$trust" <<-'PY'
			import json, sys
			part, acct, sub, wf = sys.argv[1:5]
			c = "token.actions.githubusercontent.com"
			print(json.dumps({"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": "sts:AssumeRoleWithWebIdentity",
			    "Principal": {"Federated": f"arn:{part}:iam::{acct}:oidc-provider/{c}"},
			    "Condition": {"StringEquals": {f"{c}:aud": "sts.amazonaws.com", f"{c}:sub": sub},
			                  "StringLike": {f"{c}:job_workflow_ref": wf}}}]}))
		PY
		arn=$(aws iam create-role --role-name "$name" --path "${IAM_PATH:-/}" --assume-role-policy-document "file://$trust" --max-session-duration 3600 \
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
# protected ROOT STATE: the address in STATE of each resource with prevent_destroy in ROOT or one of its modules
# (ROOT/modules/*), under whichever module instance holds it.
protected() {
	local r
	{ cat "$1"/*.tf; find "$1/modules" -name '*.tf' -exec cat {} + 2>/dev/null; } |
		awk '/^resource "/ {gsub(/"/, ""); a = $2 "." $3} /prevent_destroy *= *true/ {print a}' |
		while read -r r; do py stateaddrs "$2" "$r"; done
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
	for a in $(protected "$root" "$state"); do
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
		aws_ebs_volume.* | module.*.aws_ebs_volume.*)
			# shellcheck disable=SC2016 # expanded by the child shell
			td "$l" "delete volume $id" bash -c 'aws --region "$1" ec2 wait volume-available --volume-ids "$2" && aws --region "$1" ec2 delete-volume --volume-id "$2"' _ "$REGION" "$id" ;;
		aws_s3_bucket.* | module.*.aws_s3_bucket.*) td "$l" "empty and delete bucket $id" empty_and_delete_bucket "$id" ;;
		*) TEARDOWN_FAILED=1; record teardown "$l" FAIL "no rule to delete $a ($id); delete it by hand" ;;
		esac
	done < <(rows protected "$l")
}

# cb_teardown LABEL: Currentbot's root comes down the packet's way: its step8-destroy block, typed yes, then its
# step8-delete-volume block for each data volume the destroy kept, so the rehearsal runs what the engineer would. When
# the blocks leave anything in state, destroy_root takes the rest down and the 4-destroy check fails; a volume the
# delete block could not delete goes to the ledger for delete_protected.
cb_teardown() {
	local l=$1 vol n
	local -a vv=() vols=()
	mapfile -t vv < <(vals "$l")
	doc_block run "$l-step8-destroy" "$l-teardown" step8-destroy "${vv[@]}"
	if [ "$RC" = 0 ]; then
		record teardown "$l" PASS "step8: block step8-destroy$(grep -q 'typed yes' "$LOG" && echo ', yes typed at its prompt')"
	else TEARDOWN_FAILED=1; show_tail; record teardown "$l" FAIL "step8: block step8-destroy exit $RC"; fi
	mapfile -t vols < <(out_text | sed -nE 's/^kept: [^ ]+ (vol-[0-9a-f]+),.*/\1/p')
	for vol in ${vols[@]+"${vols[@]}"}; do
		doc_block run "$l-step8-delete-volume-$vol" "$l-teardown" step8-delete-volume "${vv[@]}" "volume-id=$vol"
		if [ "$RC" = 0 ]; then record teardown "$l" PASS "step8: block step8-delete-volume deleted $vol"
		else
			TEARDOWN_FAILED=1; show_tail; record teardown "$l" FAIL "step8: block step8-delete-volume exit $RC for $vol"
			ledger protected "$l" "module.bot.aws_ebs_volume.data" "$vol"
		fi
	done
	tf_init "$l" currentbot "$CURRENTBOT_ROOT" || { TEARDOWN_FAILED=1; record teardown "$l" FAIL "init deploy/aws/currentbot"; return 0; }
	n=$(tf "$l" currentbot "$CURRENTBOT_ROOT" state list 2>/dev/null | wc -l)
	if [ "$n" = 0 ]; then
		record 4-destroy "$l" PASS "deploy/aws/currentbot default: state lists 0 resources after the packet's step8-destroy (${#vols[@]} volume(s) kept and deleted)"
	else
		TEARDOWN_FAILED=1
		record 4-destroy "$l" FAIL "deploy/aws/currentbot default: the packet's blocks left $n in state and kept ${#vols[@]} volume(s)"
		destroy_root "$l" currentbot "$CURRENTBOT_ROOT" default -var region="$REGION" ${gr[@]+"${gr[@]}"}
	fi
}

has_root() { rows root "$1" | awk -F'\t' -v k="$2" '$1 == k' | grep -q .; }
root_ws() { rows root "$1" | awk -F'\t' -v k="$2" '$1 == k {print $2}' | sort -u; }

teardown_account() {
	local l=$1 n v kind ws id alias stack
	use_account "$l"
	stack=${A_STACK[$l]:-}
	say "teardown $l (${A_ACCT[$l]})"

	# 1. The hostname CNAMEs, gone at a public resolver before any load balancer goes.
	while IFS=$'\t' read -r n kind v; do
		[ "$kind" = host ] || continue
		dns_remove "$l" "$n" "$v"
		if dns_gone "$n"; then record teardown "$l" PASS "$n no longer resolves"
		else TEARDOWN_FAILED=1; record teardown "$l" FAIL "$n still resolves after 10 minutes"; fi
	done < <(rows dns "$l")

	# 2. Steps 7, 6 and 5, when they ran in this account. The guardrail arguments are zero or two words.
	local -a gr=()
	read -r -a gr <<< "$(guardrails)"
	if has_root "$l" web; then
		destroy_root "$l" web "$WEB_ROOT" default -var stack=web -var region="$REGION" \
			-var "custodial_key_arns=[\"$(rows web-key "$l" | head -n 1)\"]" ${gr[@]+"${gr[@]}"}
	fi
	if has_root "$l" custodial; then
		for ws in $(root_ws "$l" custodial); do
			destroy_root "$l" custodial "$KMS_ROOT" "$ws" -var-file="$(rows keys-vars "$l" | head -n 1)" ${gr[@]+"${gr[@]}"}
		done
	fi
	if has_root "$l" backup; then
		for ws in $(root_ws "$l" backup); do
			destroy_root "$l" backup "$BACKUP_ROOT" "$ws" -var stack="$ws" -var region="$REGION" -var object_lock_days=30 \
				${gr[@]+"${gr[@]}"}
		done
	fi

	if has_root "$l" currentbot; then cb_teardown "$l"; fi

	# 3. The agent roots.
	if has_root "$l" agent; then
		for ws in $(root_ws "$l" agent); do
			destroy_root "$l" agent "$AGENT_ROOT" "$ws" -var stack="$stack" -var region="$REGION" \
				-var e2b_name="$(e2b_name "$stack")" -var agent_hostname="$AGENT_HOST" -var gateway_hostname="$GATEWAY_HOST" \
				${gr[@]+"${gr[@]}"}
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

	# 6b. Step 2's images, and the snapshots behind them.
	for id in $(rows created-image "$l"); do
		local snaps
		snaps=$(aws --region "$REGION" ec2 describe-images --image-ids "$id" \
			--query 'Images[0].BlockDeviceMappings[].Ebs.SnapshotId' --output text 2>/dev/null || true)
		td "$l" "deregister image $id" aws --region "$REGION" ec2 deregister-image --image-id "$id"
		for n in $snaps; do [ "$n" = None ] || td "$l" "delete snapshot $n of $id" aws --region "$REGION" ec2 delete-snapshot --snapshot-id "$n"; done
	done
	# 6c. Check 16's restore: the volume it made, if it outlived the check, and its snapshot.
	for id in $(rows created-volume "$l"); do
		aws --region "$REGION" ec2 describe-volumes --volume-ids "$id" >/dev/null 2>&1 || continue
		aws --region "$REGION" ec2 detach-volume --volume-id "$id" >/dev/null 2>&1 || true
		# shellcheck disable=SC2016 # expanded by the child shell
		td "$l" "delete restored volume $id" bash -c 'aws --region "$1" ec2 wait volume-available --volume-ids "$2" && aws --region "$1" ec2 delete-volume --volume-id "$2"' _ "$REGION" "$id"
	done
	for id in $(rows created-snapshot "$l"); do td "$l" "delete snapshot $id" aws --region "$REGION" ec2 delete-snapshot --snapshot-id "$id"; done

	# 7. The CI roles. The provider is the root's own unless step 1 found one already there.
	if has_root "$l" ci-role; then
		local -a cv=(-var state_bucket="${A_BUCKET[$l]}" -var region="$REGION" -var "stacks=[\"$stack\"]"
			-var "alpha={subject_prefix=\"$(rows subject - | head -n 1)\"}")
		grep -q 'already exists: using it' "$RUN/steps/$l-step1-2-apply.log" 2>/dev/null && cv+=(-var create_github_oidc_provider=false)
		destroy_root "$l" ci-role "$CI_ROOT" default "${cv[@]}" ${gr[@]+"${gr[@]}"}
	fi
	for id in $(rows created-oidc "$l"); do td "$l" "delete the hand-made OIDC provider" aws iam delete-open-id-connect-provider --open-id-connect-provider-arn "$id"; done
	for id in $(rows created-nt-role "$l"); do td "$l" "delete the negative-trust control role $id" aws iam delete-role --role-name "$id"; done
	for id in $(rows created-cb-engineer "$l"); do
		td "$l" "delete the stand-in engineer role $id's policy" aws iam delete-role-policy --role-name "$id" --policy-name engineer
		td "$l" "delete the stand-in engineer role $id" aws iam delete-role --role-name "$id"
	done
	for id in $(rows created-old-key "$l"); do td "$l" "schedule the stand-in old key's deletion" aws --region "$REGION" kms schedule-key-deletion --key-id "$id" --pending-window-in-days 7; done

	# 8. Step 0's baseline, only what this run created.
	for id in $(rows created-trail "$l"); do td "$l" "delete trail $id" aws --region "$REGION" cloudtrail delete-trail --name "$id"; done
	for id in $(rows created-trail-bucket "$l"); do td "$l" "empty and delete trail bucket $id" empty_and_delete_bucket "$id"; done
	for id in $(rows created-guardduty "$l"); do td "$l" "delete GuardDuty detector $id" aws --region "$REGION" guardduty delete-detector --detector-id "$id"; done
	for id in $(rows created-analyzer "$l"); do td "$l" "delete analyzer $id" aws --region "$REGION" accessanalyzer delete-analyzer --analyzer-name "$id"; done
	for id in $(rows created-monitor "$l"); do td "$l" "delete anomaly monitor" aws --region us-east-1 ce delete-anomaly-monitor --monitor-arn "$id"; done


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

# teardown_accounts: every account's teardown at once, each in its own background shell with its own provider cache.
# A shell's exit code carries its TEARDOWN_FAILED back; ROOTS_LEFT never leaves its own account's teardown.
teardown_accounts() {
	local l pid
	PARALLEL_PIDS=()
	for l in "${ACCOUNTS[@]}"; do
		mkdir -p "$PLUGIN_CACHE/$l"
		cp -al "$PLUGIN_CACHE"/registry.* "$PLUGIN_CACHE/$l/" 2>/dev/null || true
		(
			trap - EXIT
			trap 'exit 143' TERM INT HUP
			TF_PLUGIN_CACHE_DIR=$PLUGIN_CACHE/$l
			export TF_PLUGIN_CACHE_DIR
			teardown_account "$l"
			exit "$TEARDOWN_FAILED"
		) &
		PARALLEL_PIDS+=($!)
	done
	for pid in "${PARALLEL_PIDS[@]}"; do wait "$pid" || TEARDOWN_FAILED=1; done
	PARALLEL_PIDS=()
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
	# An account's background shell still running (the run was signalled) finishes the command it is in, so no apply
	# is cut off holding its state lock, and then stops; the teardown starts after.
	if [ ${#PARALLEL_PIDS[@]} -gt 0 ]; then
		say "stopping the accounts' background shells before the teardown"
		kill -TERM "${PARALLEL_PIDS[@]}" 2>/dev/null
		wait "${PARALLEL_PIDS[@]}" 2>/dev/null
		load_state
	fi
	if [ "$STARTED" = 1 ] && [ "${HOLD_ON_FAIL:-}" = 1 ] && [ "$rc" != 0 ] && [ -z "${TEARDOWN_RUN:-}" ]; then
		say "held, not torn down (HOLD_ON_FAIL=1): continue with RESUME_RUN=$RUN, or remove it with TEARDOWN_RUN=$RUN"
		STARTED=0
	fi
	if [ "$STARTED" = 1 ]; then
		say "teardown (the run's exit so far: $rc)"
		teardown_accounts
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
	if [ -n "$RESUMED" ]; then
		echo "verdict: RESUMED. Every check that ran passed, but the run was resumed, so it does not count toward two clean runs."
		exit 4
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
	if [ -n "$RESUMED" ]; then
		load_state
		record resume - NOTE "resumed $RUN; this run does not count toward two clean runs"
	else
		for l in "${ACCOUNTS[@]}"; do check_empty "$l" before; done
	fi
	STARTED=1
	if [ -n "$CURRENTBOT_ONLY" ]; then
		record only - SKIP "CURRENTBOT_ONLY: step 0 and step 8 in the production account; steps 1 to 7 and the non-production account not run"
		phase prod-step0 step0 prod
		phase step8 step8
		say "step 0 and step 8 ran; tearing down"
		return 0
	fi
	in_parallel workload nonprod prod
	identity_checks nonprod
	identity_checks prod
	in_parallel workload_deploy nonprod prod
	for l in "${ACCOUNTS[@]}"; do
		case "$l" in nonprod | prod) ;; *) phase "$l-step0" step0 "$l" ;; esac
	done
	phase step5 step5
	phase step6 step6
	phase step7 step7
	phase step8 step8
	phase check6 check6
	say "every check ran; tearing down"
}

main "$@"
