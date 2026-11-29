#!/usr/bin/env bash
# Step 3 of docs/aws-org-standup.md, in each workload account: the agent service and its gateway behind one load
# balancer, peered to the stack's E2B host. Two passes, because a person adds DNS records between them.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> STACK=develop|production AGENT_HOST=<name> GATEWAY_HOST=<name> \
#     deploy/aws/standup/step3-agent-pair.sh cert|apply [tofu args]
#
#   cert   requests the certificate and prints the two validation CNAMEs for the DNS admin.
#   apply  everything else. It waits up to 30 minutes for the certificate, so add the records first; if it times out,
#          add them and run it again. Prints the load balancer name both hostnames CNAME to.
# On a re-run either pass prints "No changes." and the same records or name.
# E2B_NAME_PREFIX (default alpha-e2b) names the stack: develop is the prefix itself, production <prefix>-production.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}" "${AGENT_HOST:?set AGENT_HOST}" "${GATEWAY_HOST:?set GATEWAY_HOST}"
STACK=${STACK:?set STACK to develop or production}
P=${E2B_NAME_PREFIX:-alpha-e2b}
case "$STACK" in
develop) E2B=$P WS=default ;;
production) E2B=$P-production WS=production ;;
*) echo "STACK must be develop or production" >&2; exit 2 ;;
esac
PASS=${1:?say cert or apply}
shift
VARS=(-var stack="$STACK" -var region="$REGION" -var e2b_name="$E2B" -var agent_hostname="$AGENT_HOST" -var gateway_hostname="$GATEWAY_HOST")
case "$PASS" in
cert) VARS+=(-target=aws_acm_certificate.this) ;;
apply) ;;
*) echo "say cert or apply" >&2; exit 2 ;;
esac

init_root "$REPO_ROOT/agent-service/deploy/aws/agent" "$WS"
plan_apply "step3-$PASS" "${VARS[@]}" "$@"

if [ "$PASS" = cert ]; then
	echo "send to the DNS admin: these CNAMEs"
	tofu output certificate_validation_records
else
	echo "send to the DNS admin: CNAME $AGENT_HOST and $GATEWAY_HOST to $(tofu output -raw alb_dns_name)"
fi
