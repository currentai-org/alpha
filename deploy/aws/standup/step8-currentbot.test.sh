#!/bin/bash
# Offline test of step8-currentbot.sh against stub tofu and aws: a first apply prints no state-file error, any other
# failure to read state stops the script, and delete-parameters deletes one environment's parameters and only once
# that environment has left state and its host has left the account.
# Run: ./step8-currentbot.test.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
# tofu: STATE is what state lists; "none" is a root never applied, "denied" a state that cannot be read.
cat > "$work/bin/tofu" <<'S'
#!/bin/bash
echo "$*" >> "$WORK/tofu"
case "$1 ${2:-}" in
"version -json") echo '{"terraform_version": "1.13.1"}' ;;
"init "*) ;;
"state list") case "$STATE" in
	none) printf 'No state file was found!\n\nState management commands require a state file.\n' >&2; exit 1 ;;
	denied) echo 'Error: AccessDenied reading the state bucket' >&2; exit 1 ;;
	*) printf '%s' "$STATE" ;; esac ;;
"plan "*) echo 'stub plan: stopping here' >&2; exit 1 ;;
*) echo "stub tofu: unexpected $*" >&2; exit 99 ;;
esac
S
cat > "$work/bin/aws" <<'S'
#!/bin/bash
case " $* " in
# Like the real call, it lists a nested name only when asked with --recursive.
*" ssm get-parameters-by-path "*"--path /currentbot-prd "*"--recursive "*) printf '/currentbot-prd/A\t/currentbot-prd/B\n/currentbot-prd/config\n/currentbot-prd/old/C\n' ;;
*" ssm get-parameters-by-path "*"--path /currentbot-prd "*) printf '/currentbot-prd/A\t/currentbot-prd/B\n/currentbot-prd/config\n' ;;
*" ssm get-parameters-by-path "*) echo None ;;
*" ssm delete-parameter "*) a="$*"; echo "${a##*--name }" >> "$WORK/deleted" ;;
# HOST is the instance the account still has for prd, "denied" a lookup that fails. It answers only the full filter.
*" ec2 describe-instances "*"Name=tag:project,Values=currentbot Name=tag:Name,Values=currentbot,currentbot-prd Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped "*)
	[ "$HOST" != denied ] || { echo 'UnauthorizedOperation: ec2:DescribeInstances' >&2; exit 254; }
	echo "$HOST" ;;
*" ec2 describe-instances "*"Name=tag:Name,Values=currentbot,currentbot-dev "*) echo ;;
*" sts get-caller-identity "*) echo 000000000000 ;;
*) echo "stub aws: unexpected $*" >&2; exit 99 ;;
esac
S
chmod +x "$work/bin/tofu" "$work/bin/aws"
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; echo "$out" | sed 's/^/    /'; fail=1; fi; }
run() { # run STATE ARGS...
	local s=$1; shift
	rm -f "$work/tofu" "$work/deleted"
	rc=0
	out=$(env PATH="$work/bin:$PATH" WORK="$work" STATE="$s" HOST="${HOST:-}" STATE_BUCKET=b REGION=eu-west-3 AWS_PROFILE=p \
		bash ./step8-currentbot.sh "$@" 2>&1 </dev/null) || rc=$?
	deleted=$(cat "$work/deleted" 2>/dev/null | tr '\n' ' ' || true)
}
nl=$'\n'

run none apply
check "a first apply prints no state-file error" "$(grep -c 'No state file' <<<"$out" || true)" 0
check "a first apply reaches its plan" "$(grep -c '^plan ' "$work/tofu" || true)" 1
run denied apply
check "a state that cannot be read stops the apply before its plan" "$(grep -c '^plan ' "$work/tofu" || true)" 0
check "and the reason is printed" "$(grep -c 'AccessDenied reading the state bucket' <<<"$out" || true)" 1
run "aws_instance.host$nl" apply
check "a stack from before environments is refused" "$rc" 2

run "module.bot[\"prd\"].aws_instance.host$nl" delete-parameters --env prd
check "delete-parameters refuses while the environment is in state" "$rc:$deleted" "1:"
run "aws_instance.host$nl" delete-parameters --env prd
check "delete-parameters refuses while a stack from before environments has its host" "$rc:$deleted" "1:"
run denied delete-parameters --env prd
check "delete-parameters deletes nothing when state cannot be read" "$rc:$deleted" "1:"
HOST=i-0abc run none delete-parameters --env prd
check "delete-parameters refuses while the account has the environment's host, though no state file was found" "$rc:$deleted" "1:"
check "and names the host" "$(grep -c 'prd bot.s host (i-0abc)' <<<"$out" || true)" 1
HOST=denied run none delete-parameters --env prd
check "delete-parameters deletes nothing when it cannot look for the host" "$rc:$deleted" "1:"
check "and says that is why" "$(grep -c 'could not look for the prd bot.s host' <<<"$out" || true)" 1
run "aws_sns_topic.alerts$nl" delete-parameters --env prd
check "delete-parameters deletes the environment's parameters after a destroy, nested ones too" "$rc:$deleted" "0:/currentbot-prd/A /currentbot-prd/B /currentbot-prd/config /currentbot-prd/old/C "
run "" delete-parameters --env dev
check "with none to delete it says so" "$rc:$(tail -n 1 <<<"$out")" "0:deleted 0 parameter(s) under /currentbot-dev/"
run "" delete-parameters
check "delete-parameters needs an environment" "$rc:$deleted" "2:"
exit "$fail"
