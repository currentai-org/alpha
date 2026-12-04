#!/usr/bin/env bash
# Build + validate the sandbox service image. Run from a shell WITH docker daemon access:
#   deploy/build.sh
# A successful run proves: the image builds and the service modules import.
set -euo pipefail
cd "$(dirname "$0")/.."
TAG="${TAG:-agent-service:demo}"
ARGS=()
# Pass the commit as GIT_SHA, which the Dockerfile turns into AGENT_BUILD_SHA so /healthz can name the build.
# Without it /healthz reports build:"unknown". `-dirty` when the tree has uncommitted changes: an image built
# from a working copy is not the commit it names.
ARGS+=(--build-arg "GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)$(
    git diff --quiet HEAD 2>/dev/null || echo -dirty)")

echo "==> docker build -t $TAG"
docker build "${ARGS[@]}" -f deploy/Dockerfile -t "$TAG" .

echo "==> validate: modules import inside the image"
docker run --rm "$TAG" python -c "import app, store, sandbox_mcp; print('import OK — app', app.app.version)"

# The offline unit suite runs in CI / `make test` against the dev venv, NOT in the runtime image:
# pytest is a dev-only dep (requirements-dev.txt) and the tests are kept out of the image (.dockerignore).
echo "PASS: image builds + modules import ($TAG)"
