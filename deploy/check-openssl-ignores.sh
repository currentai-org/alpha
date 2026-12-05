#!/usr/bin/env bash
# Fails once a .grype.yaml ignore marked `node-openssl-below: X.Y.Z` has outlived its reason: the image's
# node reports OpenSSL X.Y.Z or later, so the system libssl entries it excuses must be removed and the gate
# allowed to judge the base image again. Run by image.yml after the vulnerability gate.
#
#   deploy/check-openssl-ignores.sh <image reference>
#
# Needs docker, unless OPENSSL_VERSION gives the version (the test fakes one this way). GRYPE_CONFIG names
# the ignore list (default .grype.yaml at the repository root). A version it cannot read fails the check.
set -euo pipefail
cd "$(dirname "$0")/.."
config="${GRYPE_CONFIG:-.grype.yaml}"

below=$(sed -n 's/.*node-openssl-below: \([0-9][0-9.]*\).*/\1/p' "$config" | sort -V | head -n 1)
if [ -z "$below" ]; then
	echo "check-openssl-ignores: no node-openssl-below entries in $config"
	exit 0
fi

version="${OPENSSL_VERSION:-}"
if [ -z "$version" ]; then
	image="${1:?usage: check-openssl-ignores.sh <image reference>}"
	version=$(docker run --rm --entrypoint /nodejs/bin/node "$image" -p process.versions.openssl) || version=""
fi
# node reports a bare version such as 3.5.9, or 3.0.13+quic on older lines.
version="${version%%+*}"
case "$version" in
[0-9]*.[0-9]*.[0-9]*) ;;
*) echo "check-openssl-ignores: could not read node's OpenSSL version (got '${version}')" >&2; exit 1 ;;
esac

if [ "$(printf '%s\n%s\n' "$below" "$version" | sort -V | head -n 1)" = "$below" ]; then
	echo "check-openssl-ignores: node bundles OpenSSL $version, at or above $below." >&2
	echo "Remove these entries from $config; they no longer have a reason:" >&2
	grep -A1 "node-openssl-below: $below" "$config" | sed -n 's/.*vulnerability: //p' >&2
	exit 1
fi
echo "check-openssl-ignores: node bundles OpenSSL $version, below $below; the marked ignores still hold."
