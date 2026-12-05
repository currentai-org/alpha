#!/usr/bin/env bash
# Prints the engineer's operating role (Appendix A, row 12) for one workload account as an IAM policy: paste it into
# the permission set's inline policy in Identity Center. Every resource is named, so the output is per account.
#
#   ACCOUNT=<id> STATE_BUCKET=<step 0's bucket> \
#   STATE_KEYS='agent/terraform.tfstate storage-backup/terraform.tfstate' \
#   SOURCE_BUCKETS='<agent source bucket> <backup source bucket>' \
#   ENV_PARAMS='/<agent name>/agent/env /<agent name>/gateway/env <backup env param>' \
#   TEAM_KEY_PARAMS='/<e2b stack name>/team-api-key' deploy/aws/standup/engineer-policy.sh
#
# The values come from the roots' outputs: the agent root's `deploy` (bucket, env_param, e2b_team_key_param), the
# backup root's `deploy` (source_bucket, env_param), and the state key each root's backend block names. Never list
# the E2B state key: shell access and state for the E2B hosts stay with the admins. REGION defaults to eu-central-1.
#
# In the production account, Currentbot's release (step 8) needs its own grants. Add, from the Currentbot root's
# outputs (deploy/aws/currentbot):
#
#   CURRENTBOT_ENVS='prd' CURRENTBOT_IMAGES_BUCKETS='<images_bucket of each env>'
#
# That adds what release.sh's secrets and release commands call: write and read the environment's parameters under
# /currentbot-<env>/ (the secrets are encrypted under a key only the host may decrypt, so nothing here reads one back),
# upload and pin an image in its bucket, and run commands on hosts tagged project=currentbot. With CURRENTBOT_ENVS set
# and STATE_BUCKET unset, the policy is Currentbot's alone, for an account that runs no agent pair.
set -euo pipefail
: "${ACCOUNT:?}"
if [ -n "${STATE_BUCKET:-}" ] || [ -z "${CURRENTBOT_ENVS:-}" ]; then
	: "${STATE_BUCKET:?}" "${STATE_KEYS:?}" "${SOURCE_BUCKETS:?}" "${ENV_PARAMS:?}" "${TEAM_KEY_PARAMS:?}"
fi
[ -z "${CURRENTBOT_ENVS:-}" ] || : "${CURRENTBOT_IMAGES_BUCKETS:?set the images bucket of each env in CURRENTBOT_ENVS}"
export REGION=${REGION:-eu-central-1} PARTITION=${PARTITION:-aws}
python3 - <<'PY'
import json, os

e = os.environ
part, acct, region = e["PARTITION"], e["ACCOUNT"], e["REGION"]
words = lambda k: e.get(k, "").split()
param = lambda name: f"arn:{part}:ssm:{region}:{acct}:parameter{name}"
statements, projects = [], []
if e.get("STATE_BUCKET"):
    bucket = f"arn:{part}:s3:::{e['STATE_BUCKET']}"
    projects += ["agent-service", "storage-backup"]
    statements += [
        {"Sid": "StateList", "Effect": "Allow", "Action": "s3:ListBucket", "Resource": bucket},
        {"Sid": "StateRead", "Effect": "Allow", "Action": "s3:GetObject", "Resource": [f"{bucket}/{k}" for k in words("STATE_KEYS")]},
        {"Sid": "SourceUpload", "Effect": "Allow", "Action": "s3:PutObject",
         "Resource": [f"arn:{part}:s3:::{b}/src/*" for b in words("SOURCE_BUCKETS")]},
        {"Sid": "EnvParameters", "Effect": "Allow", "Action": "ssm:PutParameter", "Resource": [param(p) for p in words("ENV_PARAMS")]},
        {"Sid": "TeamKey", "Effect": "Allow", "Action": "ssm:GetParameter", "Resource": [param(p) for p in words("TEAM_KEY_PARAMS")]},
    ]
if words("CURRENTBOT_ENVS"):
    images = [f"arn:{part}:s3:::{b}" for b in words("CURRENTBOT_IMAGES_BUCKETS")]
    projects += ["currentbot"]
    statements += [
        # secrets and release; compare reads them back too, and gets "unreadable here" for the secrets.
        {"Sid": "CurrentbotParameters", "Effect": "Allow", "Action": ["ssm:PutParameter", "ssm:GetParameter"],
         "Resource": [param(f"/currentbot-{env}/*") for env in words("CURRENTBOT_ENVS")]},
        {"Sid": "CurrentbotImagesList", "Effect": "Allow", "Action": "s3:ListBucket", "Resource": images},
        # release uploads images/<tag>.tar.gz; pins.sh copies it to pinned/ and retags the older pins.
        {"Sid": "CurrentbotImages", "Effect": "Allow",
         "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectTagging", "s3:PutObjectTagging"],
         "Resource": [f"{b}/{p}/*" for b in images for p in ("images", "pinned")]},
    ]
# The tags that scope every SendCommand and StartSession grant; the tag deny below keeps them fixed.
hosts = {"StringEquals": {"ssm:resourceTag/project": projects}}
statements += [
    {"Sid": "Documents", "Effect": "Allow", "Action": ["ssm:SendCommand", "ssm:StartSession"], "Resource": [
        f"arn:{part}:ssm:{region}::document/AWS-RunShellScript",
        f"arn:{part}:ssm:{region}:{acct}:document/SSM-SessionManagerRunShell"]},
    {"Sid": "Hosts", "Effect": "Allow", "Action": ["ssm:SendCommand", "ssm:StartSession"],
     "Resource": f"arn:{part}:ec2:{region}:{acct}:instance/*", "Condition": hosts},
    {"Sid": "Results", "Effect": "Allow", "Action": ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations"], "Resource": "*"},
    {"Sid": "KeysThroughS3AndSsm", "Effect": "Allow", "Action": ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"],
     "Resource": "*", "Condition": {"StringEquals": {"kms:ViaService": [f"s3.{region}.amazonaws.com", f"ssm.{region}.amazonaws.com"]}}},
    {"Sid": "Describe", "Effect": "Allow", "Action": ["ec2:Describe*", "autoscaling:Describe*"], "Resource": "*"},
    {"Sid": "TagsStayFixed", "Effect": "Deny",
     "Action": ["ec2:CreateTags", "ec2:DeleteTags", "autoscaling:CreateOrUpdateTags", "autoscaling:DeleteTags"], "Resource": "*"},
]
print(json.dumps({"Version": "2012-10-17", "Statement": statements}, indent=2))
PY
