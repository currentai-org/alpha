#!/usr/bin/env bash
# Releases the hosted production worker on the image a release tag published (image.yml's worker job), through the
# stack's alpha-web-release SSM document (deploy/aws/release.tf): the host pulls IMAGE@DIGEST, restarts the worker
# on it and waits for a fresh heartbeat. Exits non-zero, with the host's output, when the worker doesn't come up.
#
# Only the tags deploy.yml deploys to production release the worker (vX.Y.Z, vX.Y.Z-preview.N, vX.Y.Z-rc.N), so the
# worker runs the release its web runs. Any other tag (vX.Y.Z-beta.1) gets a notice and releases nothing.
# A release tag that is not the newest one (a re-run of an older tag, a hotfix on an older line) also releases
# nothing, so the worker never moves back behind the web. RELEASE_TAGS (one per line) overrides the repository's
# tags, which are otherwise read with git ls-remote.
# Needs TAG, IMAGE, DIGEST, and, for a release tag, AWS credentials for the stack's release role and WORKER_REGION,
# WORKER_INSTANCE_ID and WORKER_DOCUMENT.
set -euo pipefail
: "${TAG:?}" "${IMAGE:?}" "${DIGEST:?}"
if ! [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-(preview|rc)\.[0-9]+)?$ ]]; then
	echo "::notice title=worker not released::$TAG is not a release tag deploy.yml deploys to production, so the worker keeps its image."
	exit 0
fi
release_re='^v([0-9]+)\.([0-9]+)\.([0-9]+)(-(preview|rc)\.([0-9]+))?$'
# Sort key for a production tag: major minor patch, then preview < rc < stable, then the pre-release number.
sort_key() {
	[[ "$1" =~ $release_re ]] || return 1
	local rank=2
	case "${BASH_REMATCH[5]}" in preview) rank=0 ;; rc) rank=1 ;; esac
	echo "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]} $rank ${BASH_REMATCH[6]:-0} $1"
}
tags=${RELEASE_TAGS-$(git ls-remote --tags --refs "https://github.com/${GITHUB_REPOSITORY:?}" | sed 's#.*refs/tags/##')}
newest=$({ printf '%s\n' "$TAG"; printf '%s\n' "$tags"; } | while read -r t; do sort_key "$t" || true; done |
	sort -k1,1n -k2,2n -k3,3n -k4,4n -k5,5n | tail -n 1 | cut -d' ' -f6)
if [ "$newest" != "$TAG" ]; then
	echo "::notice title=worker not released::$TAG is older than the newest release tag $newest, so the worker keeps its image."
	exit 0
fi
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "::error::not a digest: $DIGEST"; exit 2; }
: "${WORKER_REGION:?}" "${WORKER_INSTANCE_ID:?}" "${WORKER_DOCUMENT:?}"
image="$IMAGE@$DIGEST"
poll=${POLL_SECONDS:-5}
cmd=$(aws ssm send-command --region "$WORKER_REGION" --instance-ids "$WORKER_INSTANCE_ID" \
	--document-name "$WORKER_DOCUMENT" --parameters "image=$image" --timeout-seconds 600 \
	--comment "release $TAG" --query Command.CommandId --output text)
echo "sent $WORKER_DOCUMENT to $WORKER_INSTANCE_ID: $cmd"
st=Pending
for _ in $(seq 1 120); do
	sleep "$poll"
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
echo "worker released on $image for $TAG" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
