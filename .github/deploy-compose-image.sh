#!/usr/bin/env bash
# Which image the deploy-compose smoke runs, for web's image (IMAGE_NAME=alpha, the default) or the data
# profile's (IMAGE_NAME=alpha-datasette, printed as DATASETTE_IMAGE). On a pull request or in the merge queue
# (GITHUB_EVENT_NAME), always this commit's image, so a change is tested as written; on a push, the one
# deploy/compose.yaml pins when it is published, and this prints nothing. When the pinned tag is missing from the registry and is the version in
# .release-please-manifest.json, the stack runs this commit's image instead, built in the job, and this
# prints ALPHA_IMAGE=localhost:5000/alpha:this-commit for $GITHUB_ENV. A release pull request bumps the
# pin to a version whose image is built only once the tag is pushed after the merge, so that change gets
# a warning, as does a change that pins an image its base did not pin at all. Any other run (the base
# already pinned the missing tag) gets an error annotation: anyone pulling this compose file gets an
# image that does not exist. ghcr refuses an anonymous token for a package that does not exist or is not
# public, and either counts as missing, since a self-hoster's anonymous pull fails the same way. A pin to a missing tag that is not the
# release version is a broken pin and fails.
#   BASE_SHA=<the commit this change applies to> .github/deploy-compose-image.sh >> "$GITHUB_ENV"
# PINNED, VERSION and BASE_PIN override what is read from the files and the base commit (the test uses them).
set -euo pipefail
cd "$(dirname "$0")/.."
name=${IMAGE_NAME:-alpha}
case "$name" in
	alpha) var=ALPHA_IMAGE ;;
	alpha-datasette) var=DATASETTE_IMAGE ;;
	*) echo "::error::IMAGE_NAME is alpha or alpha-datasette, not '$name'" >&2; exit 1 ;;
esac
repo=currentai-org/$name
pin_in() { sed -nE "s/.*ghcr\.io\/currentai-org\/$name:([^}]+)\}.*/\1/p" | head -n 1; }
pinned=${PINNED:-$(pin_in < deploy/compose.yaml)}
version=${VERSION:-$(jq -r '."."' .release-please-manifest.json)}
[ -n "$pinned" ] || { echo "::error::no ghcr.io/$repo:<tag> pin found in deploy/compose.yaml" >&2; exit 1; }
if token=$(curl -sS --fail --max-time 20 "https://ghcr.io/token?scope=repository:$repo:pull" 2>/dev/null | jq -er .token); then
	code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H "Authorization: Bearer $token" \
		-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
		"https://ghcr.io/v2/$repo/manifests/$pinned")
else
	code=404
fi
if [ "$code" = 200 ]; then
	echo "deploy/compose.yaml pins $pinned, which is published" >&2
	# A pull request or the merge queue tests the change itself, so its stack runs this commit's image even
	# when the pin is published; a push to main keeps the pinned image, which is what a self-hoster pulls.
	case "${GITHUB_EVENT_NAME:-}" in
		pull_request | merge_group)
			echo "the smoke runs this commit's image, built in the job, to test the change" >&2
			echo "$var=localhost:5000/$name:this-commit"
			;;
	esac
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
if [ -z "${BASE_PIN+set}" ]; then
	BASE_PIN=
	if [[ ${BASE_SHA:-} =~ ^[0-9a-f]{40}$ ]] && [ "$BASE_SHA" != 0000000000000000000000000000000000000000 ]; then
		BASE_PIN=$(curl -sS --fail --max-time 20 "https://raw.githubusercontent.com/currentai-org/alpha/$BASE_SHA/deploy/compose.yaml" | pin_in) &&
			BASE_PIN=${BASE_PIN:-none} || BASE_PIN=
	fi
fi
if [ "$BASE_PIN" = none ]; then
	echo "::warning title=new image pin::deploy/compose.yaml newly pins ghcr.io/$repo:$pinned, which the next release publishes. The smoke runs this commit's image, built in the job." >&2
elif [ -n "$BASE_PIN" ] && [ "$BASE_PIN" != "$pinned" ]; then
	echo "::warning title=release being cut::deploy/compose.yaml pins $pinned, the release this change cuts, whose image is built after its tag. The smoke runs this commit's image, built in the job." >&2
else
	echo "::error title=pinned image missing::deploy/compose.yaml pins ghcr.io/$repo:$pinned, which was never published, so a self-hoster's pull fails until that tag is pushed. The smoke runs this commit's image, built in the job." >&2
fi
echo "$var=localhost:5000/$name:this-commit"
