#!/usr/bin/env bash
# Step 8 of docs/aws-org-standup.md, in the production account: Currentbot, the Slack intake agent, on one EC2 host
# (deploy/aws/currentbot, its README). Nothing connects in, so there is no DNS or certificate pass.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> deploy/aws/standup/step8-currentbot.sh apply [tofu args]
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
# This root creates no SSM parameter; release.sh writes them. A stack applied from an older checkout still has them in
# its state, where a plan would delete the live parameters: its README's migration takes them out of state first.
if tofu state list | grep -q '^aws_ssm_parameter\.\(secret\|config\)'; then
	echo "this stack's state still holds its SSM parameters; see deploy/aws/currentbot/README.md, A stack whose state" \
		"holds its parameters" >&2
	exit 2
fi
CHECK_SECRETS=1 plan_apply step8 -var region="$REGION" "$@"

echo "instance:  $(tofu output -raw instance_id)"
echo "host role: $(tofu output -raw host_role_arn)"
echo "volume:    $(tofu output -raw data_volume_id)"
echo "reads:     $(tofu output -json parameters | python3 -c 'import json, sys; print(" ".join(json.load(sys.stdin)))')"
