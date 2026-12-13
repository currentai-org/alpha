#!/usr/bin/env bash
# Before the first apply: which roles and users already in this account could reach Currentbot once it exists. It
# reads IAM only and changes nothing. For each principal, IAM's policy simulator answers whether its own policies
# (and permissions boundary) allow a command or session on a project=currentbot instance, a write to the bot's
# parameters, passing or rewriting the bot's roles, rewriting a key policy, changing an instance's user data, or
# reading, copying or sharing a snapshot of its disk, or making a volume from one. The account's administrators will be
# listed; anyone else listed is someone the bot's secrets would be readable by, so decide about them before applying
# (README, Before the first apply). Service-linked roles are skipped. SCPs and resource policies are not simulated.
# Reading an instance's user data is left out: the host's holds the secrets' names and no value.
#
#   AWS_PROFILE=<admin-profile> [REGION=eu-central-1] [ENV=prd] deploy/aws/currentbot/reach-check.sh
#
# Exit 0, with one line per principal that can reach the bot (or "none").
# shellcheck disable=SC2016 # backticks are JMESPath literals
set -euo pipefail
REGION=${REGION:-eu-central-1}
ENV=${ENV:-prd}
bot=currentbot-$ENV
read -r acct part < <(aws sts get-caller-identity --query '[Account,Arn]' --output text | awk '{split($2, a, ":"); print $1, a[2]}')

instance="arn:$part:ec2:$REGION:$acct:instance/i-0123456789abcdef0"
param="arn:$part:ssm:$REGION:$acct:parameter/$bot/SLACK_BOT_TOKEN"
role="arn:$part:iam::$acct:role/$bot-host"
# A snapshot's ARN carries no account: AWS gives its format as arn:${Partition}:ec2:${Region}::snapshot/${SnapshotId}.
# https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html#amazonec2-resources-for-iam-policies
snapshot="arn:$part:ec2:$REGION::snapshot/snap-0123456789abcdef0"
key="arn:$part:kms:$REGION:$acct:key/00000000-0000-0000-0000-000000000000"
actions=(ssm:SendCommand ssm:StartSession ssm:PutParameter iam:PassRole iam:UpdateAssumeRolePolicy iam:PutRolePolicy
	kms:PutKeyPolicy ec2:ModifyInstanceAttribute ec2:ModifySnapshotAttribute ec2:CopySnapshot
	ec2:CreateVolume ebs:GetSnapshotBlock)
# The tags the bot's instance carries, so a policy scoped to them is judged as it would be on the real host.
# shellcheck disable=SC2054 # each element is one --context-entries shorthand, commas included
context=(ContextKeyName=aws:ResourceTag/project,ContextKeyValues=currentbot,ContextKeyType=string
	ContextKeyName=ssm:resourceTag/project,ContextKeyValues=currentbot,ContextKeyType=string)

principals=$(
	aws iam list-roles --query 'Roles[?!starts_with(Path, `/aws-service-role/`)].Arn' --output text
	aws iam list-users --query 'Users[].Arn' --output text
)
found=0
for p in $principals; do
	case "$p" in *":role/"*"currentbot-"*) continue ;; esac
	allowed=$(aws iam simulate-principal-policy --policy-source-arn "$p" --action-names "${actions[@]}" \
		--resource-arns "$instance" "$param" "$role" "$key" "$snapshot" --context-entries "${context[@]}" \
		--query 'EvaluationResults[?EvalDecision==`allowed`].EvalActionName' --output text 2>/dev/null) ||
		{ echo "$p: could not simulate (no permission to, or an unsupported principal)"; continue; }
	[ -n "$allowed" ] || continue
	found=1
	read -r -a list <<< "$allowed"
	echo "$p: $(printf '%s\n' "${list[@]}" | sort -u | tr '\n' ' ')"
done
[ "$found" = 1 ] || echo none
