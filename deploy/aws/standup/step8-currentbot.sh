#!/usr/bin/env bash
# Step 8 of docs/aws-org-standup.md, in the production account: Currentbot, the Slack intake agent, on one EC2 host
# (deploy/aws/currentbot, its README). Nothing connects in, so there is no DNS or certificate pass.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> deploy/aws/standup/step8-currentbot.sh apply [tofu args]
#
# The production account runs prd, the default; the development account passes -var 'bots={dev={}}'.
#
# Prints the instance, its role and the parameters it reads, names and ARNs only. It refuses a plan that would put a
# secret in state, or drop or narrow a statement of the host's policy as it stands (secrets-out-of-state.py). On a re-run, "No changes." and the
# same lines.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}"
PASS=${1:?say apply}
shift
[ "$PASS" = apply ] || { echo "say apply" >&2; exit 2; }

init_root "$REPO_ROOT/deploy/aws/currentbot"
# A stack applied from a checkout before environments has its host at the root's top level, its SSM parameters
# among them: a plan would delete them all and build anew. Its README section moves it first. The alerting
# resources (alerting.tf) live at the root on purpose, so the test is the old host's address, as split-shared-host.sh
# reads it.
if tofu state list | grep -qx 'aws_instance\.host'; then
	echo "this stack predates environments (its state has top-level resources); see deploy/aws/currentbot/README.md," \
		"A stack from before environments" >&2
	exit 2
fi
CHECK_SECRETS=1 plan_apply step8 -var region="$REGION" "$@"

# One block per environment the stack runs.
for o in instance_id host_role_arn data_volume_id parameters; do tofu output -json "$o"; done | python3 -c '
import json, sys
d = [json.loads(l) for l in sys.stdin.read().splitlines() if l.strip()]
inst, role, vol, params = d
for env in sorted(inst):
    print(f"{env}:")
    print(f"  instance:  {inst[env]}")
    print(f"  host role: {role[env]}")
    print(f"  volume:    {vol[env]}")
    print(f"  reads:     {chr(32).join(params[env])}")'

