#!/usr/bin/env bash
# Make the E2B host's sandbox template this checkout's signed sandbox image, now, over SSM, so nothing runs on a laptop
# and the team API key never leaves the host. Usage: [E2B_TEMPLATE_ALIAS="sandbox hermes"] build-on-host.sh <instance-id> [aws profile]
# An empty profile ('') uses the ambient credentials, as agent-service-deploy.yml's template job does after
# assuming its OIDC role.
#
# The host's own host-config does the same on every new host and every 30 minutes (host-template.sh); this runs it at
# once, for a tree whose image sandbox-image.yml has just pushed. It waits up to 45 minutes for that image to appear
# (wait-for-image.sh).
set -euo pipefail
export AWS_PAGER=""  # at a terminal the AWS CLI otherwise pages its output through less and waits for a key
instance=$1 profile=${2-${AWS_PROFILE:?pass the aws profile of the account holding the E2B hosts, or '' for ambient credentials}}
aws_() { if [ -n "$profile" ]; then aws --profile "$profile" "$@"; else aws "$@"; fi; }
here=$(cd "$(dirname "$0")" && pwd)
image=$("$here/wait-for-image.sh")

bundle=$(tar -C "$here" -czf - host-template.sh build.mjs smoke.mjs sigstore-trusted-root.json | base64 | tr -d '\n') # one line; -w0 is GNU only
script=$(cat <<SH
set -e
d=\$(mktemp -d); echo "$bundle" | base64 -d | tar -C "\$d" -xzf -
s=0
SANDBOX_IMAGE='$image' E2B_TEMPLATE_ALIAS='${E2B_TEMPLATE_ALIAS:-sandbox hermes}' bash "\$d/host-template.sh" "\$d" || s=\$?
rm -rf "\$d"
exit \$s
SH
)
params=$(python3 -c 'import json,sys; print(json.dumps({"commands": [sys.stdin.read()], "executionTimeout": ["3600"]}))' <<<"$script")
cmd=$(aws_ ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "$params" --query Command.CommandId --output text)
echo "ssm command $cmd: $image"
until status=$(aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$instance" \
  --query Status --output text 2>/dev/null) && [ "$status" != InProgress ] && [ "$status" != Pending ]; do sleep 15; done
aws_ ssm get-command-invocation --command-id "$cmd" --instance-id "$instance" \
  --query '[StandardOutputContent,StandardErrorContent]' --output text
[ "$status" = Success ]
