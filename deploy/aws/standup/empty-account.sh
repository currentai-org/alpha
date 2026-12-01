#!/usr/bin/env bash
# The empty-account listing: what the packet's roots, scripts and deploys can leave in an account, one line per type
# with its count. rehearse.sh runs it before step 0 (an account must start empty) and after its teardown (it must end
# empty). Run by hand it lists the account AWS_PROFILE names.
#
#   AWS_PROFILE=<admin profile> [REGION=eu-central-1] [EMPTY_ALLOWED_ROLES='<role> ...'] \
#     deploy/aws/standup/empty-account.sh [before|after] [<owned file>]
#
# Not counted: OrganizationAccountAccessRole, service-linked roles (path /aws-service-role/ or a name starting
# AWSServiceRole), Identity Center roles (path /aws-reserved/), the roles EMPTY_ALLOWED_ROLES names, AWS-managed KMS
# keys, keys pending deletion, and trails an organization delivers into the account (shadow trails).
# GuardDuty detectors, Access Analyzer analyzers and Cost Anomaly Detection monitors are often supplied by the
# organization, so they count only when the owned file (lines "guardduty <detector id>", "analyzer <name>",
# "monitor <arn>") names them: before step 0 they are listed for the record and never fail the listing.
#
# It prints "<type>  <count>" per type and ends with "listing: empty" or "listing: NOT EMPTY (<n> types)".
# Exit codes: 0 empty, 1 not empty or a type could not be listed (printed as ERROR), 2 bad arguments.
export AWS_PAGER=""  # at a terminal the AWS CLI otherwise pages its output through less and waits for a key

# empty_listing PHASE [OWNED_FILE]: print the listing for the account AWS_PROFILE names; returns 0 when every type
# counts zero.
empty_listing() {
	local phase=${1:-after} owned=${2:-} region=${REGION:-eu-central-1} acct bad=0 n
	case "$phase" in before | after) ;; *) echo "phase is before or after" >&2; return 2 ;; esac
	acct=$(aws sts get-caller-identity --query Account --output text) || { echo "ERROR cannot read the caller identity"; return 1; }
	echo "account $acct, region $region, phase $phase"

	# _count TYPE CMD...: run CMD, which prints one number, and print the line. A failed call is an ERROR, never a 0.
	# What CMD writes to stderr (the names behind a count, or the error) is indented under the line.
	_count() {
		local type=$1 out err
		shift
		err=$(mktemp)
		if out=$("$@" 2>"$err") && [[ "$out" =~ ^[0-9]+$ ]]; then
			printf '%-48s %s\n' "$type" "$out"
			if [ "$out" != 0 ]; then
				bad=$((bad + 1))
				sed 's/^/    /' "$err"
			fi
		else
			printf '%-48s ERROR %s\n' "$type" "$(cat "$err" - <<<"$out" | tr '\n' ' ' | cut -c1-200)"
			bad=$((bad + 1))
		fi
		rm -f "$err"
	}
	# _owned KIND: the ids of that kind the owned file names, one per line.
	_owned() { [ -n "$owned" ] && [ -f "$owned" ] && awk -v k="$1" '$1 == k {print $2}' "$owned" || true; }
	local -a r=(--region "$region")
	# shellcheck disable=SC2016 # JMESPath backticks throughout
	{
		_count "instances (not terminated)" aws ec2 describe-instances "${r[@]}" \
			--filters Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down \
			--query 'length(Reservations[].Instances[])' --output text
		_count "elastic ips" aws ec2 describe-addresses "${r[@]}" --query 'length(Addresses)' --output text
		_count "ebs volumes" aws ec2 describe-volumes "${r[@]}" --query 'length(Volumes)' --output text
		_count "amis owned" aws ec2 describe-images "${r[@]}" --owners self --query 'length(Images)' --output text
		_count "snapshots owned" aws ec2 describe-snapshots "${r[@]}" --owner-ids self --query 'length(Snapshots)' --output text
		_count "vpcs (non-default)" aws ec2 describe-vpcs "${r[@]}" --filters Name=is-default,Values=false \
			--query 'length(Vpcs)' --output text
		_count "security groups (non-default)" aws ec2 describe-security-groups "${r[@]}" \
			--query 'length(SecurityGroups[?GroupName!=`default`])' --output text
		_count "network interfaces" aws ec2 describe-network-interfaces "${r[@]}" --query 'length(NetworkInterfaces)' --output text
		_count "vpc peering connections (active)" aws ec2 describe-vpc-peering-connections "${r[@]}" \
			--filters Name=status-code,Values=initiating-request,pending-acceptance,provisioning,active \
			--query 'length(VpcPeeringConnections)' --output text
		_count "vpc endpoints" aws ec2 describe-vpc-endpoints "${r[@]}" --query 'length(VpcEndpoints)' --output text
		_count "flow logs" aws ec2 describe-flow-logs "${r[@]}" --query 'length(FlowLogs)' --output text
		_count "load balancers" aws elbv2 describe-load-balancers "${r[@]}" --query 'length(LoadBalancers)' --output text
		_count "target groups" aws elbv2 describe-target-groups "${r[@]}" --query 'length(TargetGroups)' --output text
		_count "auto scaling groups" aws autoscaling describe-auto-scaling-groups "${r[@]}" \
			--query 'length(AutoScalingGroups)' --output text
		_count "launch templates" aws ec2 describe-launch-templates "${r[@]}" --query 'length(LaunchTemplates)' --output text
		_count "acm certificates" aws acm list-certificates "${r[@]}" --query 'length(CertificateSummaryList)' --output text
		_count "ssm parameters" aws ssm describe-parameters "${r[@]}" --query 'length(Parameters)' --output text
		_count "ssm documents (owned)" aws ssm list-documents "${r[@]}" --filters Key=Owner,Values=Self \
			--query 'length(DocumentIdentifiers)' --output text
		_count "ssm associations" aws ssm list-associations "${r[@]}" --query 'length(Associations)' --output text
		_count "secrets manager secrets" aws secretsmanager list-secrets "${r[@]}" --query 'length(SecretList)' --output text
		_count "rds db instances" aws rds describe-db-instances "${r[@]}" --query 'length(DBInstances)' --output text
		_count "rds snapshots (manual)" aws rds describe-db-snapshots "${r[@]}" --snapshot-type manual \
			--query 'length(DBSnapshots)' --output text
		_count "rds subnet groups" aws rds describe-db-subnet-groups "${r[@]}" --query 'length(DBSubnetGroups)' --output text
		_count "ecr repositories" aws ecr describe-repositories "${r[@]}" --query 'length(repositories)' --output text
		_count "cloudwatch log groups" aws logs describe-log-groups "${r[@]}" --query 'length(logGroups)' --output text
		_count "resolver query log configs (owned)" aws route53resolver list-resolver-query-log-configs "${r[@]}" \
			--query "length(ResolverQueryLogConfigs[?OwnerId=='$acct'])" --output text
		_count "resolver firewall rule groups (owned)" aws route53resolver list-firewall-rule-groups "${r[@]}" \
			--query "length(FirewallRuleGroups[?OwnerId=='$acct'])" --output text
		_count "resolver firewall domain lists (own)" aws route53resolver list-firewall-domain-lists "${r[@]}" \
			--query 'length(FirewallDomainLists[?ManagedOwnerName==null])' --output text
		_count "kms keys (customer, not pending deletion)" _kms_customer_keys "$region"
		_count "s3 buckets (all regions)" aws s3api list-buckets --query 'length(Buckets)' --output text
		_count "cloudtrail trails (own, not shadow)" aws cloudtrail describe-trails "${r[@]}" --no-include-shadow-trails \
			--query "length(trailList[?contains(TrailARN, ':$acct:')])" --output text
		_count "sns topics" aws sns list-topics "${r[@]}" --query 'length(Topics)' --output text
		_count "eventbridge rules (default bus, own)" aws events list-rules "${r[@]}" \
			--query 'length(Rules[?ManagedBy==null])' --output text
		_count "iam oidc providers" aws iam list-open-id-connect-providers --query 'length(OpenIDConnectProviderList)' --output text
		_count "iam instance profiles" aws iam list-instance-profiles --query 'length(InstanceProfiles)' --output text
		_count "iam users" aws iam list-users --query 'length(Users)' --output text
		_count "iam policies (customer-managed)" aws iam list-policies --scope Local --query 'length(Policies)' --output text
		_count "iam roles (not org, service-linked or sso)" _iam_roles_left
	}
	# The three an organization often supplies.
	local d a m
	if [ "$phase" = before ]; then
		printf '%-48s %s (listed only: an organization may supply it)\n' "guardduty detectors" \
			"$(aws guardduty list-detectors "${r[@]}" --query 'length(DetectorIds)' --output text 2>&1)"
		printf '%-48s %s (listed only)\n' "access analyzers" \
			"$(aws accessanalyzer list-analyzers "${r[@]}" --query 'length(analyzers)' --output text 2>&1)"
		printf '%-48s %s (listed only)\n' "cost anomaly monitors" \
			"$(aws --region us-east-1 ce get-anomaly-monitors --query 'length(AnomalyMonitors)' --output text 2>&1)"
	else
		n=0
		for d in $(_owned guardduty); do
			aws guardduty get-detector "${r[@]}" --detector-id "$d" >/dev/null 2>&1 && n=$((n + 1))
		done
		_count "guardduty detectors (this run's)" echo "$n"
		n=0
		for a in $(_owned analyzer); do
			aws accessanalyzer get-analyzer "${r[@]}" --analyzer-name "$a" >/dev/null 2>&1 && n=$((n + 1))
		done
		_count "access analyzers (this run's)" echo "$n"
		n=0
		for m in $(_owned monitor); do
			[ "$(aws --region us-east-1 ce get-anomaly-monitors --monitor-arn-list "$m" \
				--query 'length(AnomalyMonitors)' --output text 2>/dev/null || echo 0)" = 0 ] || n=$((n + 1))
		done
		_count "cost anomaly monitors (this run's)" echo "$n"
	fi
	echo "service-linked roles (left on purpose, not counted): $(aws iam list-roles --path-prefix /aws-service-role/ \
		--query 'Roles[].RoleName' --output text 2>&1 | tr '\t' ' ')"
	if [ "$bad" = 0 ]; then
		echo "listing: empty"
	else
		echo "listing: NOT EMPTY ($bad types)"
		return 1
	fi
}

# _kms_customer_keys REGION: the customer-managed keys that are not pending deletion.
_kms_customer_keys() {
	local k n=0 meta
	for k in $(aws kms list-keys --region "$1" --query 'Keys[].KeyId' --output text); do
		meta=$(aws kms describe-key --region "$1" --key-id "$k" --query 'KeyMetadata.[KeyManager,KeyState]' --output text) || return 1
		case "$meta" in CUSTOMER*PendingDeletion | CUSTOMER*PendingReplicaDeletion | AWS*) ;; CUSTOMER*) n=$((n + 1)) ;; esac
	done
	echo "$n"
}

# _iam_roles_left: the roles that are neither the organization's access role, service-linked, Identity Center's, nor
# named in EMPTY_ALLOWED_ROLES. Prints the count; the names go to stderr, so a failure line shows them.
_iam_roles_left() {
	local json
	json=$(aws iam list-roles --output json) || return 1
	python3 -c 'import json, sys
roles = json.loads(sys.argv[1])["Roles"]
allowed = set(sys.argv[2].split())
left = [r["RoleName"] for r in roles
        if r["RoleName"] not in allowed and r["RoleName"] != "OrganizationAccountAccessRole"
        and not r["RoleName"].startswith("AWSServiceRole")
        and not r["Path"].startswith(("/aws-service-role/", "/aws-reserved/"))]
if left:
    print("roles left: " + " ".join(left), file=sys.stderr)
print(len(left))' "$json" "${EMPTY_ALLOWED_ROLES:-}"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -uo pipefail
	empty_listing "${1:-after}" "${2:-}"
	exit $?
fi
