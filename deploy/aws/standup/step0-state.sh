#!/usr/bin/env bash
# Step 0a of docs/aws-org-standup.md, in each workload account: what every OpenTofu root here assumes exists.
#   - the Auto Scaling service-linked role, so step 2's first launch does not race its creation
#   - the KMS key the E2B root encrypts its state and plans with (alias/tofu-state), rotation on
#   - the state bucket: versioned, public access blocked, SSE-KMS under alias/tofu-state by default, noncurrent
#     versions expire after 90 days, non-TLS denied, and E2B and Currentbot state readable and writable only by the
#     admin roles named in ADMIN_ROLE_PATTERNS
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<name> ADMIN_ROLE_PATTERNS='<pattern> [<pattern> ...]' \
#     deploy/aws/standup/step0-state.sh
#
# ADMIN_ROLE_PATTERNS are IAM role ARNs, each either exact or an ArnLike pattern. An Identity Center role's ARN changes
# when its permission set is reprovisioned, so name it by pattern:
#   arn:aws:iam::<account>:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_<permission set>_*
# Each pattern must match at least one role in the account now. An assumed-role ARN (arn:aws:sts::...) is refused: it
# names one session, not a role.
#
# Re-running changes nothing: every resource is looked up first and only created when missing. Output, one line per
# item: "created <thing>" on a first run, "ok <thing>" after.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

: "${STATE_BUCKET:?set STATE_BUCKET to the state bucket name}"
: "${ADMIN_ROLE_PATTERNS:?set ADMIN_ROLE_PATTERNS to the role ARNs or patterns allowed to read E2B and Currentbot state}"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PART=$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)

# --- The admin roles the admin-only state deny exempts ---
read -r -a patterns <<< "$ADMIN_ROLE_PATTERNS"
roles_json=$(aws iam list-roles --query 'Roles[].Arn' --output json)
for p in "${patterns[@]}"; do
	case "$p" in
	"arn:$PART:iam::$ACCOUNT:role/"*) ;;
	*) echo "refusing $p: name a role in this account (arn:$PART:iam::$ACCOUNT:role/...), not a session or another account" >&2; exit 2 ;;
	esac
	n=$(python3 -c 'import fnmatch, json, sys
print(sum(fnmatch.fnmatchcase(a, sys.argv[1]) for a in json.loads(sys.argv[2])))' "$p" "$roles_json")
	[ "$n" -gt 0 ] || { echo "refusing $p: it matches no role in this account" >&2; exit 2; }
	echo "ok admin pattern $p ($n role(s) now)"
done
admins=$(python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "${patterns[@]}")

# --- The Auto Scaling service-linked role ---
# In a fresh account the first Auto Scaling group creates it implicitly and launches two seconds later, before IAM has
# propagated it, which fails the apply with "Authentication Failure. Launching EC2 instance failed."
if aws iam get-role --role-name AWSServiceRoleForAutoScaling >/dev/null 2>&1; then
	echo "ok role AWSServiceRoleForAutoScaling"
else
	aws iam create-service-linked-role --aws-service-name autoscaling.amazonaws.com >/dev/null
	echo "created role AWSServiceRoleForAutoScaling"
fi

# --- The state key ---
# The account's default key policy: IAM policies decide who may use it. The admin roles can. The agent pair's deploy
# role may use it only through S3 (step 1's KmsThroughS3AndSsm), so it reads its own stack's state, which the bucket
# now encrypts under this key, but cannot decrypt E2B's state, which OpenTofu encrypts with this key directly.
if key=$(aws_ kms describe-key --key-id alias/tofu-state --query KeyMetadata.KeyId --output text 2>/dev/null); then
	echo "ok key alias/tofu-state"
else
	key=$(aws_ kms create-key --description "OpenTofu state and plan encryption" --query KeyMetadata.KeyId --output text)
	aws_ kms create-alias --alias-name alias/tofu-state --target-key-id "$key"
	echo "created key alias/tofu-state"
fi
aws_ kms enable-key-rotation --key-id "$key"

# --- The state bucket ---
if aws_ s3api head-bucket --bucket "$STATE_BUCKET" >/dev/null 2>&1; then
	echo "ok bucket $STATE_BUCKET"
else
	aws_ s3api create-bucket --bucket "$STATE_BUCKET" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
	echo "created bucket $STATE_BUCKET"
fi
aws_ s3api put-public-access-block --bucket "$STATE_BUCKET" --public-access-block-configuration \
	BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws_ s3api put-bucket-versioning --bucket "$STATE_BUCKET" --versioning-configuration Status=Enabled
# Every object written from now on is encrypted under the state key; one written before stays SSE-S3 until its next
# write. A bucket key keeps the KMS calls to one per object rather than one per request.
key_arn=$(aws_ kms describe-key --key-id alias/tofu-state --query KeyMetadata.Arn --output text)
aws_ s3api put-bucket-encryption --bucket "$STATE_BUCKET" --server-side-encryption-configuration \
	"{\"Rules\":[{\"ApplyServerSideEncryptionByDefault\":{\"SSEAlgorithm\":\"aws:kms\",\"KMSMasterKeyID\":\"$key_arn\"},\"BucketKeyEnabled\":true}]}"
aws_ s3api put-bucket-lifecycle-configuration --bucket "$STATE_BUCKET" --lifecycle-configuration >/dev/null \
	'{"Rules":[{"ID":"expire-noncurrent","Status":"Enabled","Filter":{},"NoncurrentVersionExpiration":{"NoncurrentDays":90}}]}'
policy=$(python3 - "$PART" "$STATE_BUCKET" "$admins" <<'PY'
import json, sys
part, bucket, admins = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
arn = f"arn:{part}:s3:::{bucket}"
print(json.dumps({"Version": "2012-10-17", "Statement": [
    {"Sid": "DenyNonTLS", "Effect": "Deny", "Principal": "*", "Action": "s3:*",
     "Resource": [arn, f"{arn}/*"], "Condition": {"Bool": {"aws:SecureTransport": "false"}}},
    {"Sid": "E2BStateAdminOnly", "Effect": "Deny", "Principal": "*", "Action": "s3:GetObject",
     "Resource": [f"{arn}/e2b/*", f"{arn}/env:/*/e2b/*"],
     "Condition": {"ArnNotLike": {"aws:PrincipalArn": admins}}},
    # Currentbot's state holds no secret (its root creates no parameter), and only an administrator applies it, so
    # nobody else reads or writes it: the engineer's release.sh needs no state.
    {"Sid": "CurrentbotStateAdminOnly", "Effect": "Deny", "Principal": "*",
     "Action": ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
     "Resource": [f"{arn}/currentbot/*", f"{arn}/env:/*/currentbot/*"],
     "Condition": {"ArnNotLike": {"aws:PrincipalArn": admins}}},
]}))
PY
)
aws_ s3api put-bucket-policy --bucket "$STATE_BUCKET" --policy "$policy"
echo "state bucket policy now:"
aws_ s3api get-bucket-policy --bucket "$STATE_BUCKET" --query Policy --output text | python3 -m json.tool

echo "send back: state bucket $STATE_BUCKET"
