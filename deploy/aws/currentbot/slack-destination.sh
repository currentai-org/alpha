#!/usr/bin/env bash
# Makes or updates the EventBridge API destination that posts alarm notices to Slack, outside OpenTofu, so the
# webhook's URL never enters state. The URL comes on stdin and reaches AWS through a file only this user can read,
# never a command line. Prints the destination's ARN, which the apply takes as -var slack_destination_arn=<arn>
# (README, Slack).
#
#   <webhook URL on stdin> | AWS_PROFILE=<admin profile> [REGION=eu-central-1] deploy/aws/currentbot/slack-destination.sh
#
# REGION must be the root's -var region (eu-central-1 by default): an EventBridge rule targets only an API destination
# in its own region.
#
# The URL is a Slack Workflow Builder webhook trigger whose one variable is `text`, the only body alerting.tf sends.
# The connection's API-key header is a placeholder: an EventBridge connection must name an authorization, and Slack
# ignores the header. Run again with a new URL to replace it; the ARN stays the same.
set -euo pipefail

REGION=${REGION:-eu-central-1}
NAME=currentbot-slack

IFS= read -r url || true
[[ "$url" =~ ^https://hooks\.slack\.com/(triggers|workflows|services)/[A-Za-z0-9/_-]+$ ]] ||
	{ echo "stdin is not a Slack webhook URL (https://hooks.slack.com/...)" >&2; exit 2; }

tmp=$(mktemp)
chmod 600 "$tmp"
trap 'rm -f "$tmp"' EXIT

ev() { aws --region "$REGION" events "$@"; }

if conn=$(ev describe-connection --name "$NAME" --query ConnectionArn --output text 2>/dev/null); then
	echo "connection $NAME exists"
else
	conn=$(ev create-connection --name "$NAME" --authorization-type API_KEY \
		--description "Placeholder authorization for the Slack webhook, which ignores it" \
		--auth-parameters 'ApiKeyAuthParameters={ApiKeyName=X-Unused,ApiKeyValue=unused}' \
		--query ConnectionArn --output text)
	echo "connection $NAME created"
fi

# The URL goes to python on stdin (printf is a shell builtin), so it never appears in a process's command line.
printf '%s' "$url" | python3 -c 'import json,sys; json.dump({"Name": sys.argv[1], "ConnectionArn": sys.argv[2],
  "InvocationEndpoint": sys.stdin.read(), "HttpMethod": "POST", "InvocationRateLimitPerSecond": 1}, open(sys.argv[3], "w"))' \
	"$NAME" "$conn" "$tmp"
unset url

if ev describe-api-destination --name "$NAME" >/dev/null 2>&1; then
	dest=$(ev update-api-destination --cli-input-json "file://$tmp" --query ApiDestinationArn --output text)
	echo "api destination $NAME updated"
else
	dest=$(ev create-api-destination --cli-input-json "file://$tmp" --query ApiDestinationArn --output text)
	echo "api destination $NAME created"
fi
echo "slack_destination_arn = $dest"
