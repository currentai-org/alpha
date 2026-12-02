#!/bin/bash
# image-tag.sh: the sandbox image's tag for this checkout, tree-<16 hex>, named by the git trees of the two
# directories its build reads (this one and ../hermes). sandbox-image.yml pushes that tag from main, and step 2 hands
# it to the E2B host, which verifies the image's signature and builds the template from its digest. Committed content
# only: an uncommitted edit changes nothing here, and the deploy scripts refuse a dirty tree anyway.
set -euo pipefail
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
ref=${1:-HEAD}
printf '%s %s\n' "$(git -C "$root" rev-parse "$ref:agent-service/deploy/e2b-template")" \
  "$(git -C "$root" rev-parse "$ref:agent-service/deploy/hermes")" | git hash-object --stdin | cut -c1-16 | sed 's/^/tree-/'
