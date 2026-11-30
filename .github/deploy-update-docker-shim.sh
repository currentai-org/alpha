#!/usr/bin/env bash
# CI only: `docker` on PATH for .github/deploy-update-walk.sh, so a starting release's deploy/update.sh runs
# unmodified against a release built in this job, which is neither published nor signed. Two calls change;
# every other call goes to the real docker unchanged:
#   - `docker run ... <cosign> verify ghcr.io/currentai-org/alpha:<candidate> ...` prints the digest of the
#     image this job built, in cosign's output shape, instead of verifying a signature that cannot exist.
#   - `docker compose ...` in a directory whose .env sets ALPHA_IMAGE to ghcr.io/currentai-org/alpha@<that
#     digest> runs with ALPHA_IMAGE pointing at the same digest in the job's registry, which compose reads
#     ahead of .env. The old release's image, and every other image, is pulled as on a real host.
# Env (from the walk's prepare step): UPDATE_REAL_DOCKER, UPDATE_CANDIDATE, UPDATE_DIGEST, UPDATE_LOCAL_REPO.
set -euo pipefail
real=${UPDATE_REAL_DOCKER:?}
published=ghcr.io/currentai-org/alpha

if [ "${1:-}" = run ]; then
	verify=0 target=0
	for arg in "$@"; do
		[ "$arg" = verify ] && verify=1
		[ "$arg" = "$published:${UPDATE_CANDIDATE:?}" ] && target=1
	done
	if [ "$verify" = 1 ] && [ "$target" = 1 ]; then
		echo "docker shim: $published:$UPDATE_CANDIDATE is this job's unsigned build; answering cosign with ${UPDATE_DIGEST:?}" >&2
		printf '[{"critical":{"image":{"docker-manifest-digest":"%s"}}}]\n' "$UPDATE_DIGEST"
		exit 0
	fi
fi

if [ "${1:-}" = compose ] && [ -f .env ] && grep -qx "ALPHA_IMAGE=$published@${UPDATE_DIGEST:?}" .env; then
	export ALPHA_IMAGE="${UPDATE_LOCAL_REPO:?}@$UPDATE_DIGEST"
fi
exec "$real" "$@"
