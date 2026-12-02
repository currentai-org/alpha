#!/usr/bin/env bash
# Print this checkout's sandbox image pinned to its digest, ghcr.io/currentai-org/alpha-sandbox:tree-<hash>@sha256:…
# (image-tag.sh), once ghcr.io serves it. sandbox-image.yml pushes it from main; until it has, this waits, up to
# WAIT_FOR_IMAGE_S (45 minutes). The host then verifies the signature on exactly that digest (host-template.sh).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=ghcr.io/currentai-org/alpha-sandbox
image=$repo:$("$here/image-tag.sh")
limit=${WAIT_FOR_IMAGE_S:-2700}

# The tag is public, so an anonymous pull token reads its manifest. Until it exists ghcr.io refuses the token; that
# is the wait, so its errors are not printed.
t=0
until digest=$(token=$(curl -fsS "https://ghcr.io/token?scope=repository:${repo#ghcr.io/}:pull" | python3 -c 'import json, sys; print(json.load(sys.stdin)["token"])') &&
  curl -fsS -o /dev/null -D - -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json' \
    "https://ghcr.io/v2/${repo#ghcr.io/}/manifests/${image##*:}" |
  tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *\(sha256:[0-9a-f]\{64\}\)$/\1/p') 2>/dev/null && [ -n "$digest" ]; do
  [ $t -ge "$limit" ] && { echo "$image did not appear in $((limit / 60)) minutes: did sandbox-image.yml run for this tree on main?" >&2; exit 1; }
  [ $t -gt 0 ] || echo "waiting for $image" >&2
  sleep 30
  t=$((t + 30))
done
echo "$image@$digest"
