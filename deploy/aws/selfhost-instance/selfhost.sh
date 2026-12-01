#!/usr/bin/env bash
# Stand up, check or tear down one self-host preset host (README.md beside this file).
#
#   selfhost.sh up     <preset> <tag>   # params, plan (read and guarded), apply, DNS, version check, cited smoke
#   selfhost.sh check  <preset> <tag>   # the version check and the cited smoke only
#   selfhost.sh down   <preset>         # destroy, remove params and DNS, then list what is left (must be nothing)
#
# Needs: AWS_PROFILE for the account, SELFHOST_ACCOUNT (the account id it must be), tofu, jq, curl.
# Presets that send turns out need SELFHOST_MODEL_URL and SELFHOST_MODEL_KEY in the environment, e.g. from
# a secrets manager's `run --`; neither is printed, put on a command line, or written to state.
# Optional: SELFHOST_STATE_BUCKET (default alpha-selfhost-dogfood-<account>), SELFHOST_VERCEL_SCOPE and
# SELFHOST_DNS_ZONE to manage the A record with the Vercel CLI (otherwise it prints the record to add).
set -euo pipefail
export AWS_PAGER=""  # at a terminal the AWS CLI otherwise pages its output through less and waits for a key
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
cmd=${1:?up, check or down}
preset=${2:?preset}
tag=${3:-}
region=${SELFHOST_REGION:-eu-central-1}
domain=selfhost.aipotluck.org
host=$preset.$domain
params=/selfhost-dogfood/$preset

die() { echo "selfhost: $*" >&2; exit 1; }
[ -f "$here/presets/$preset.env" ] || die "no presets/$preset.env"
for t in tofu jq curl; do command -v "$t" >/dev/null || die "needs $t"; done

# The smallest box deploy/features.json's boxes allow for the preset, one size up where the OS would leave
# under 1 GB beside the measured peak.
case $preset in
	box-provider) itype=t4g.medium ;;   # boxes: base, web search, reranker fit 2 CPUs and 2 GB (peak 1.7 GB)
	laptop-offline) itype=t4g.xlarge ;; # boxes: base and the 1.5B local model fit 4 CPUs and 6 GB
	my-cloud) itype=t4g.medium ;;
	*) die "unknown preset $preset" ;;
esac

account=$(aws sts get-caller-identity --query Account --output text)
[ "$account" = "${SELFHOST_ACCOUNT:?set SELFHOST_ACCOUNT to the account id this must run in}" ] \
	|| die "AWS_PROFILE reaches account $account, not SELFHOST_ACCOUNT $SELFHOST_ACCOUNT"
bucket=${SELFHOST_STATE_BUCKET:-alpha-selfhost-dogfood-$account}

export TF_DATA_DIR=${TF_DATA_DIR:-$here/.terraform-$preset} TF_IN_AUTOMATION=1
tf() { tofu -chdir="$here" "$@"; }

state_bucket() {
	aws s3api head-bucket --bucket "$bucket" 2>/dev/null && return
	aws s3api create-bucket --bucket "$bucket" --region "$region" \
		--create-bucket-configuration LocationConstraint="$region" >/dev/null
	aws s3api put-public-access-block --bucket "$bucket" --public-access-block-configuration \
		BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
	aws s3api put-bucket-versioning --bucket "$bucket" --versioning-configuration Status=Enabled
	aws s3api put-bucket-tagging --bucket "$bucket" --tagging 'TagSet=[{Key=purpose,Value=selfhost-dogfood}]'
}

init() {
	state_bucket
	tf init -input=false -reconfigure -backend-config="bucket=$bucket" -backend-config="region=$region" \
		-backend-config="key=selfhost-dogfood/$preset.tfstate" >/dev/null
}

# A digest for a public image tag, from the registry's own API (no docker needed).
digest() { # digest REGISTRY REPO TAG
	local reg=$1 repo=$2 t=$3 token auth=https://$1/token service=$1
	# Docker Hub's tokens come from auth.docker.io, for the service named registry.docker.io.
	[ "$reg" != registry-1.docker.io ] || { auth=https://auth.docker.io/token; service=registry.docker.io; }
	token=$(curl -fsS "$auth?service=$service&scope=repository:$repo:pull" | jq -r '.token // .access_token')
	curl -fsSI -H "Authorization: Bearer $token" \
		-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
		"https://$reg/v2/$repo/manifests/$t" | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}'
}

# One SecureString, its value passed in a 0600 file so it never sits on a command line.
put_secure() { # put_secure NAME VALUE
	local f
	f=$(mktemp)
	chmod 600 "$f"
	jq -n --arg n "$1" --arg v "$2" '{Name:$n,Value:$v,Type:"SecureString",Overwrite:true}' > "$f"
	aws ssm put-parameter --region "$region" --cli-input-json "file://$f" >/dev/null
	rm -f "$f"
}

# Refuses a plan that would change or remove anything not tagged purpose=selfhost-dogfood, or replace
# anything but the host itself (a new tag or answers file is a new host, by design).
guard() { # guard PLANFILE
	local bad
	tf show -json "$1" > "$TF_DATA_DIR/plan.json"
	bad=$(jq -r '.resource_changes[]
		| select(.change.actions != ["no-op"] and .change.actions != ["read"] and .change.actions != ["create"])
		| select((.change.before.tags_all.purpose // "selfhost-dogfood") != "selfhost-dogfood"
			or ((.change.actions | index("delete")) and .address != "aws_instance.host" and env.GUARD_DESTROY != "1"))
		| "\(.change.actions | join("+")) \(.address)"' "$TF_DATA_DIR/plan.json")
	jq -r '.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"])
		| "  \(.change.actions | join("+")) \(.address)"' "$TF_DATA_DIR/plan.json"
	[ -z "$bad" ] || die "plan touches what it must not; nothing applied:
$bad"
}

dns() { # dns add|rm IP
	local zone=${SELFHOST_DNS_ZONE:-} name=${host%."${SELFHOST_DNS_ZONE:-}"} id
	if [ -z "${SELFHOST_VERCEL_SCOPE:-}" ] || [ -z "$zone" ]; then
		[ "$1" = add ] && echo "selfhost: add DNS: $host A $2" || echo "selfhost: remove the DNS record for $host"
		return
	fi
	for id in $(vercel dns ls "$zone" --scope "$SELFHOST_VERCEL_SCOPE" 2>/dev/null | awk -v n="$name" '$2 == n && $3 == "A" {print $1}'); do
		vercel dns rm "$id" --scope "$SELFHOST_VERCEL_SCOPE" --yes >/dev/null
	done
	[ "$1" = rm ] || vercel dns add "$zone" "$name" A "$2" --scope "$SELFHOST_VERCEL_SCOPE" >/dev/null
}

check() {
	local v=""
	[ -n "$tag" ] || die "check needs the tag"
	for _ in $(seq 1 80); do
		v=$(curl -fsS --max-time 10 "https://$host/chat/api/version" 2>/dev/null | jq -r .version 2>/dev/null) || v=""
		[ "$v" = "$tag" ] && break
		sleep 15
	done
	[ "$v" = "$tag" ] || die "https://$host/chat/api/version says '${v:-nothing}', not $tag, after 20 minutes"
	echo "selfhost: https://$host/chat/api/version reports $v"
	SMOKE_BASE=https://$host SMOKE_WEB_SEARCH=always SMOKE_DELETE=1 "$repo/deploy/smoke.sh"
}

case $cmd in
	up)
		[ -n "$tag" ] || die "up needs the tag, e.g. 0.3.0-preview.21"
		if [ "$preset" != laptop-offline ]; then
			put_secure "$params/model-url" "${SELFHOST_MODEL_URL:?set SELFHOST_MODEL_URL}"
			put_secure "$params/model-key" "${SELFHOST_MODEL_KEY:?set SELFHOST_MODEL_KEY}"
		fi
		image=ghcr.io/currentai-org/alpha@$(digest ghcr.io currentai-org/alpha "$tag")
		caddy=caddy@$(digest registry-1.docker.io library/caddy "${SELFHOST_CADDY_TAG:-2.10-alpine}")
		[[ $image == *@sha256:* && $caddy == *@sha256:* ]] || die "could not resolve the image digests"
		init
		tf plan -input=false -out="$TF_DATA_DIR/up.plan" -var "preset=$preset" -var "tag=$tag" \
			-var "image=$image" -var "caddy_image=$caddy" -var "instance_type=$itype" -var "region=$region" >/dev/null
		echo "selfhost: plan for $preset at $tag on $itype:"
		guard "$TF_DATA_DIR/up.plan"
		tf apply -input=false "$TF_DATA_DIR/up.plan" >/dev/null
		dns add "$(tf output -raw public_ip)"
		check
		;;
	check) check ;;
	down)
		init
		tf plan -destroy -input=false -out="$TF_DATA_DIR/down.plan" -var "preset=$preset" -var "tag=0.0.0" \
			-var "image=x@sha256:$(printf '0%.0s' {1..64})" -var "caddy_image=x@sha256:$(printf '0%.0s' {1..64})" \
			-var "instance_type=$itype" -var "region=$region" >/dev/null
		echo "selfhost: destroy plan for $preset:"
		GUARD_DESTROY=1 guard "$TF_DATA_DIR/down.plan"
		tf apply -input=false "$TF_DATA_DIR/down.plan" >/dev/null
		aws ssm delete-parameters --region "$region" --names "$params/model-url" "$params/model-key" >/dev/null 2>&1 || true
		dns rm ""
		left=""
		for _ in 1 2 3 4 5 6; do # the tagging API lags a destroy by a minute or two
			left=$(aws resourcegroupstaggingapi get-resources --region "$region" \
				--tag-filters "Key=purpose,Values=selfhost-dogfood" "Key=preset,Values=$preset" \
				--query 'ResourceTagMappingList[].ResourceARN' --output text)
			[ -n "$left" ] || break
			sleep 30
		done
		[ -z "$left" ] || die "still tagged purpose=selfhost-dogfood preset=$preset: $left"
		echo "selfhost: $preset is down; nothing tagged purpose=selfhost-dogfood preset=$preset is left in $region"
		;;
	*) die "up, check or down, not $cmd" ;;
esac
