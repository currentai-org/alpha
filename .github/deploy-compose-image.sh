#!/usr/bin/env bash
# Which image the deploy-compose smoke runs. Normally the one deploy/compose.yaml pins, and this prints
# nothing. A release pull request bumps that pin to a version whose image is built only once the tag is
# pushed after the merge, so the pinned tag is missing from the registry until then. When the missing
# tag is exactly the version in .release-please-manifest.json, the release being cut, this prints
# ALPHA_IMAGE=<the newest published 0.x image> for $GITHUB_ENV, with a warning. A pin to any other
# missing tag is a broken pin and fails.
#   .github/deploy-compose-image.sh >> "$GITHUB_ENV"
# PINNED and VERSION override what is read from the files (the test uses them).
set -euo pipefail
cd "$(dirname "$0")/.."
repo=currentai-org/alpha
pinned=${PINNED:-$(sed -nE 's/.*ghcr\.io\/currentai-org\/alpha:([^}]+)\}.*/\1/p' deploy/compose.yaml | head -n 1)}
version=${VERSION:-$(jq -r '."."' .release-please-manifest.json)}
[ -n "$pinned" ] || { echo "::error::no ghcr.io/$repo:<tag> pin found in deploy/compose.yaml" >&2; exit 1; }
token=$(curl -sS --fail --max-time 20 "https://ghcr.io/token?scope=repository:$repo:pull" | jq -r .token)
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H "Authorization: Bearer $token" \
	-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
	"https://ghcr.io/v2/$repo/manifests/$pinned")
if [ "$code" = 200 ]; then
	echo "deploy/compose.yaml pins $pinned, which is published" >&2
	exit 0
fi
if [ "$code" != 404 ]; then
	echo "::error::the registry answered $code for $pinned" >&2
	exit 1
fi
if [ "$pinned" != "$version" ]; then
	echo "::error::deploy/compose.yaml pins $pinned, which is not published and is not the release being cut ($version)" >&2
	exit 1
fi
newest=$(curl -sS --fail --max-time 20 -H "Authorization: Bearer $token" "https://ghcr.io/v2/$repo/tags/list?n=1000" |
	jq -r '.tags[]' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$' | sort -V | tail -n 1)
[ -n "$newest" ] || { echo "::error::no published release image to run in its place" >&2; exit 1; }
echo "::warning title=release being cut::deploy/compose.yaml pins $pinned, the release this change cuts, whose image is built after its tag. The smoke runs $newest, the newest published image."
echo "ALPHA_IMAGE=ghcr.io/$repo:$newest"
