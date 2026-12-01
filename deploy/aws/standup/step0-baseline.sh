#!/usr/bin/env bash
# Step 0b of docs/aws-org-standup.md, in each workload account: the account's audit and detection, only where the
# organization does not already supply them. In an organization with an organization trail, delegated GuardDuty and
# an organization analyzer this creates nothing and says so; a second trail would be a paid second copy of the same
# management events.
#   - a multi-region CloudTrail trail with log file validation, into its own versioned bucket, unless an
#     organization trail already logs this account
#   - GuardDuty, unless a detector exists (an organization's delegated administrator enables one in each member)
#   - an IAM Access Analyzer account analyzer, unless the account already has an analyzer
#   - a Cost Anomaly Detection monitor, unless one exists
#
#   AWS_PROFILE=<admin profile> deploy/aws/standup/step0-baseline.sh
#
# Output, one line per item: "created <thing>", "ok <thing>", or "skip <thing>: <what supplies it>".
set -euo pipefail
. "$(dirname "$0")/lib.sh"

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PART=$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)
TRAIL=${TRAIL_NAME:-account-trail}
# The trail bucket is cloudtrail-<account>-<region>-<random>. S3 can hold a deleted bucket's name for over a day (a
# name deleted 25.6 hours earlier still answered BucketAlreadyExists), so a fixed name breaks the next stand-up in an
# account whose trail bucket was ever deleted. A re-run finds its bucket again from the trail, or from the one bucket
# with this prefix. TRAIL_BUCKET names one explicitly.
TRAIL_BUCKET_PREFIX=cloudtrail-$ACCOUNT-$REGION

if org=$(aws organizations describe-organization --query Organization.Id --output text 2>/dev/null); then
	echo "account $ACCOUNT is in organization $org"
	mgmt=$(aws organizations describe-organization --query Organization.MasterAccountId --output text)
	[ "$mgmt" != "$ACCOUNT" ] || { echo "this is the organization's management account; run the packet in a member account" >&2; exit 2; }
else
	echo "account $ACCOUNT is standalone"
fi

# --- CloudTrail ---
# A member account sees an organization trail as a shadow trail with IsOrganizationTrail set.
# shellcheck disable=SC2016 # JMESPath backticks
org_trail=$(aws_ cloudtrail describe-trails --include-shadow-trails \
	--query 'trailList[?IsOrganizationTrail==`true`] | [0].Name' --output text)
if [ "$org_trail" != None ]; then
	echo "skip trail: organization trail $org_trail logs this account"
else
	if [ -z "${TRAIL_BUCKET:-}" ]; then
		TRAIL_BUCKET=$(aws_ cloudtrail describe-trails --trail-name-list "$TRAIL" \
			--query 'trailList[0].S3BucketName' --output text)
	fi
	if [ -z "$TRAIL_BUCKET" ] || [ "$TRAIL_BUCKET" = None ]; then
		found=$(aws_ s3api list-buckets --query "Buckets[?starts_with(Name, '$TRAIL_BUCKET_PREFIX-')].Name" --output text)
		# shellcheck disable=SC2086 # bucket names hold no spaces; word count is the number of buckets
		case $(echo $found | wc -w | tr -d ' ') in
		0) TRAIL_BUCKET=$TRAIL_BUCKET_PREFIX-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n') ;;
		1) TRAIL_BUCKET=$found ;;
		*)
			echo "more than one bucket could be this account's trail bucket, and no trail $TRAIL names one: ${found//$'\t'/ }." >&2
			echo "Delete the ones you don't want, or set TRAIL_BUCKET to the one to use, and run this again." >&2
			exit 1
			;;
		esac
	fi
	if aws_ s3api head-bucket --bucket "$TRAIL_BUCKET" >/dev/null 2>&1; then
		echo "ok bucket $TRAIL_BUCKET"
	else
		aws_ s3api create-bucket --bucket "$TRAIL_BUCKET" \
			--create-bucket-configuration LocationConstraint="$REGION" >/dev/null
		echo "created bucket $TRAIL_BUCKET"
	fi
	aws_ s3api put-public-access-block --bucket "$TRAIL_BUCKET" --public-access-block-configuration \
		BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
	aws_ s3api put-bucket-versioning --bucket "$TRAIL_BUCKET" --versioning-configuration Status=Enabled
	aws_ s3api put-bucket-encryption --bucket "$TRAIL_BUCKET" --server-side-encryption-configuration \
		'{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
	trail_arn="arn:$PART:cloudtrail:$REGION:$ACCOUNT:trail/$TRAIL"
	aws_ s3api put-bucket-policy --bucket "$TRAIL_BUCKET" --policy "$(cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Sid":"AclCheck","Effect":"Allow","Principal":{"Service":"cloudtrail.amazonaws.com"},"Action":"s3:GetBucketAcl",
  "Resource":"arn:$PART:s3:::$TRAIL_BUCKET","Condition":{"StringEquals":{"aws:SourceArn":"$trail_arn"}}},
 {"Sid":"Write","Effect":"Allow","Principal":{"Service":"cloudtrail.amazonaws.com"},"Action":"s3:PutObject",
  "Resource":"arn:$PART:s3:::$TRAIL_BUCKET/AWSLogs/$ACCOUNT/*",
  "Condition":{"StringEquals":{"s3:x-amz-acl":"bucket-owner-full-control","aws:SourceArn":"$trail_arn"}}},
 {"Sid":"DenyNonTLS","Effect":"Deny","Principal":"*","Action":"s3:*",
  "Resource":["arn:$PART:s3:::$TRAIL_BUCKET","arn:$PART:s3:::$TRAIL_BUCKET/*"],
  "Condition":{"Bool":{"aws:SecureTransport":"false"}}}]}
EOF
)"
	if aws_ cloudtrail get-trail --name "$TRAIL" >/dev/null 2>&1; then
		echo "ok trail $TRAIL"
	else
		aws_ cloudtrail create-trail --name "$TRAIL" --s3-bucket-name "$TRAIL_BUCKET" \
			--is-multi-region-trail --enable-log-file-validation >/dev/null
		echo "created trail $TRAIL"
	fi
	aws_ cloudtrail start-logging --name "$TRAIL"
fi

# --- GuardDuty ---
if [ "$(aws_ guardduty list-detectors --query 'length(DetectorIds)' --output text)" != 0 ]; then
	admin=$(aws_ guardduty get-administrator-account --detector-id \
		"$(aws_ guardduty list-detectors --query 'DetectorIds[0]' --output text)" \
		--query Administrator.AccountId --output text 2>/dev/null || echo None)
	if [ "$admin" != None ]; then echo "skip guardduty: managed by administrator account $admin"; else echo "ok guardduty"; fi
else
	aws_ guardduty create-detector --enable >/dev/null
	echo "created guardduty"
fi

# --- Access Analyzer ---
if [ "$(aws_ accessanalyzer list-analyzers --query 'length(analyzers)' --output text)" != 0 ]; then
	echo "ok access-analyzer: $(aws_ accessanalyzer list-analyzers --query 'analyzers[].[name,type]' --output text | tr '\n\t' '; ')"
else
	aws_ accessanalyzer create-analyzer --analyzer-name external-access --type ACCOUNT >/dev/null
	echo "created access-analyzer external-access"
fi

# --- Cost anomaly monitor ---
# Cost Explorer's API lives in us-east-1 whatever the workload region.
if [ "$(aws --region us-east-1 ce get-anomaly-monitors --query 'length(AnomalyMonitors)' --output text)" != 0 ]; then
	echo "ok cost-anomaly-monitor"
else
	aws --region us-east-1 ce create-anomaly-monitor --anomaly-monitor \
		'{"MonitorName":"services","MonitorType":"DIMENSIONAL","MonitorDimension":"SERVICE"}' >/dev/null
	echo "created cost-anomaly-monitor"
fi
