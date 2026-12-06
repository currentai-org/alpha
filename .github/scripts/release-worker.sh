#!/usr/bin/env bash
# Releases a hosted deployment's worker on the image this run published (image.yml's worker job), through the
# stack's alpha-web-release SSM document (deploy/aws/release.tf): the host pulls IMAGE@DIGEST, restarts the worker
# on it and waits for a fresh heartbeat. Exits non-zero, with the host's output, when the worker doesn't come up.
# Needs AWS credentials for the stack's release role, and WORKER_REGION, WORKER_INSTANCE_ID, WORKER_DOCUMENT.
set -euo pipefail
: "${IMAGE:?}" "${DIGEST:?}" "${WORKER_REGION:?}" "${WORKER_INSTANCE_ID:?}" "${WORKER_DOCUMENT:?}"
image="$IMAGE@$DIGEST"
cmd=$(aws ssm send-command --region "$WORKER_REGION" --instance-ids "$WORKER_INSTANCE_ID" \
	--document-name "$WORKER_DOCUMENT" --parameters "image=$image" --timeout-seconds 600 \
	--comment "release ${GITHUB_SHA:-}" --query Command.CommandId --output text)
echo "sent $WORKER_DOCUMENT to $WORKER_INSTANCE_ID: $cmd"
st=Pending
for _ in $(seq 1 120); do
	sleep 5
	st=$(aws ssm get-command-invocation --region "$WORKER_REGION" --command-id "$cmd" \
		--instance-id "$WORKER_INSTANCE_ID" --query Status --output text 2>/dev/null || echo Pending)
	case "$st" in Pending | InProgress | Delayed) ;; *) break ;; esac
done
aws ssm get-command-invocation --region "$WORKER_REGION" --command-id "$cmd" --instance-id "$WORKER_INSTANCE_ID" \
	--query '[StandardOutputContent,StandardErrorContent]' --output text || true
if [ "$st" != Success ]; then
	echo "::error::the worker release ended $st on $image"
	exit 1
fi
echo "worker released on $image" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
