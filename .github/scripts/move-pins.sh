#!/usr/bin/env bash
# Points the compose defaults and the README commands at a release whose image is published. The
# release pull request no longer moves these pins, so main never names an image a stranger cannot pull:
# pin-release.yml runs this once image.yml has published and signed a tag, and opens a pull request.
#
# The version is replaced on each line marked `x-release-please-version` and inside each
# `x-release-please-start-version` … `x-release-please-end` block of the files below (the markers keep
# their release-please names, so the files read as before). The current version is the one
# deploy/compose.yaml pins. Nothing changes when the new version is that one or older (a re-run of an
# old tag), or when its image does not resolve anonymously, the way a stranger's pull asks.
#
#   [REGISTRY=https://ghcr.io] .github/scripts/move-pins.sh 0.3.0-preview.27
# Writes moved=true|false and from=<old version> to $GITHUB_OUTPUT. Needs curl and jq.
set -euo pipefail
cd "$(dirname "$0")/../.."
repo=currentai-org/alpha
registry=${REGISTRY:-https://ghcr.io}
files=(deploy/compose.yaml deploy/README.md selfhost/compose.release.yaml selfhost/README.md)
new=${1:?usage: move-pins.sh <version, no v>}
new=${new#v}
out() { [ -z "${GITHUB_OUTPUT:-}" ] || echo "$1" >> "$GITHUB_OUTPUT"; }
semver='[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?'
[[ $new =~ ^$semver$ ]] || { echo "$new is not a release version" >&2; exit 1; }

old=$(grep -oE "ghcr\.io/$repo:$semver" deploy/compose.yaml | sed -n '1s#.*:##p')
[ -n "$old" ] || { echo "no ghcr.io/$repo:<version> pin in deploy/compose.yaml" >&2; exit 1; }
out "from=$old"
if [ "$new" = "$old" ]; then
	echo "the pins already name $new"
	out moved=false; exit 0
fi
# sort -V orders 1.2.0-preview.3 after 1.2.0, so the pre-release suffix is swapped for ~ while sorting.
newest=$(printf '%s\n%s\n' "$old" "$new" | sed 's/-/~/' | sort -V | sed -n '$s/~/-/p')
if [ "$newest" != "$new" ]; then
	echo "$new is older than the pinned $old, so the pins stay"
	out moved=false; exit 0
fi

token=$(curl -sS --fail --max-time 20 "$registry/token?scope=repository:$repo:pull" | jq -r '.token // empty')
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H "Authorization: Bearer $token" \
	-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
	"$registry/v2/$repo/manifests/$new")
[ "$code" = 200 ] || { echo "ghcr.io/$repo:$new answers $code to an anonymous pull, so the pins stay on $old" >&2; exit 1; }

for f in "${files[@]}"; do
	awk -v old="$old" -v new="$new" '
		function swap(s,   i, r) { r = ""; while ((i = index(s, old)) > 0) { r = r substr(s, 1, i - 1) new; s = substr(s, i + length(old)) } return r s }
		/x-release-please-start-version/ { block = 1 }
		/x-release-please-end/ { block = 0 }
		{ print ((block || /x-release-please-version/) ? swap($0) : $0) }
	' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
done
# The old tag ends at a character no version holds, so moving preview.2 to preview.20 leaves no false match.
left=$(grep -nE "$repo:${old//./\\.}([^-.0-9a-z]|\$)" "${files[@]}" || true)
[ -z "$left" ] || { echo "a pin to $old is outside any marker, so it did not move:" >&2; echo "$left" >&2; exit 1; }
echo "moved the pins from $old to $new"
out moved=true
