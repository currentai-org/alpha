#!/usr/bin/env bash
# Step 1 of docs/aws-org-standup.md, in each workload account: the CI roles in sandbox/deploy/aws/e2b/ci-role,
# for the one stack this account runs.
# Looks for the account's GitHub OIDC provider first and passes create_github_oidc_provider=false when one is there,
# so an account with an earlier GitHub setup does not fail with EntityAlreadyExists (which a plan cannot see coming).
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> STACK=develop|production \
#     ALPHA_SUBJECT='repo:<owner>@<owner id>/<repo>@<repo id>' deploy/aws/standup/step1-ci-roles.sh [tofu args]
#
# ALPHA_SUBJECT is the repository's immutable OIDC subject prefix:
#   gh api repos/<owner>/<repo> --jq '"repo:\(.owner.login)@\(.owner.id)/\(.name)@\(.id)"'
# E2B_NAME_PREFIX and DEPLOY_ROLE_PREFIX (defaults alpha-e2b, alpha-agent-deploy) name the roles and the hosts they
# reach; an existing installation sets both to its live names (docs/aws-org-standup.md, An existing installation).
# Extra arguments go to tofu plan after the script's own (a rehearsal passes -var 'alpha={...environment=...}').
#
# On a first run the plan adds 5 resources with no provider in the account, 4 with one, then prints the role ARNs to
# send back; develop adds 2 more, the worker's deploy role and its policy (worker-deploy.tf). On a re-run: "No
# changes." and the same ARNs.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET}" "${ALPHA_SUBJECT:?set ALPHA_SUBJECT}"
STACK=${STACK:?set STACK to develop or production}
case "$STACK" in develop | production) ;; *) echo "STACK must be develop or production" >&2; exit 2 ;; esac
VARS=(-var state_bucket="$STATE_BUCKET" -var region="$REGION" -var "stacks=[\"$STACK\"]"
	-var "alpha={subject_prefix=\"$ALPHA_SUBJECT\"}"
	-var e2b_name_prefix="${E2B_NAME_PREFIX:-alpha-e2b}" -var deploy_role_prefix="${DEPLOY_ROLE_PREFIX:-alpha-agent-deploy}")

init_root "$REPO_ROOT/sandbox/deploy/aws/e2b/ci-role"

# A provider this root created is in its own state; only one made some other way is "existing".
mine=$(tofu state list 2>/dev/null | grep -c '^aws_iam_openid_connect_provider\.' || true)
# shellcheck disable=SC2016 # JMESPath backticks
there=$(aws iam list-open-id-connect-providers --query \
	'length(OpenIDConnectProviderList[?ends_with(Arn, `/token.actions.githubusercontent.com`)])' --output text)
if [ "$there" != 0 ] && [ "$mine" = 0 ]; then
	echo "the GitHub OIDC provider already exists: using it (create_github_oidc_provider=false)"
	VARS+=(-var create_github_oidc_provider=false)
else
	echo "the GitHub OIDC provider is this root's own (create_github_oidc_provider=true)"
fi

plan_apply step1 "${VARS[@]}" "$@"
echo "send back:"
tofu output
