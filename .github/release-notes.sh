#!/usr/bin/env bash
# Prints CHANGELOG.md's section for one version, without its heading: the text a GitHub release for that
# version carries. Exits 1, printing nothing, when CHANGELOG.md has no section for it or the section is empty,
# so a tag cut without its CHANGELOG entry fails instead of publishing an empty release.
#
#   .github/release-notes.sh 0.3.0-preview.12 [CHANGELOG.md]
set -euo pipefail
version=${1:?usage: release-notes.sh VERSION [CHANGELOG]}
changelog=${2:-CHANGELOG.md}
notes=$(awk -v v="$version" '/^## \[/ { p = index($0, "## [" v "]") == 1; if (p) found = 1; next } p' "$changelog")
if [ -z "$(tr -d '[:space:]' <<< "$notes")" ]; then
	echo "no CHANGELOG.md section for $version" >&2
	exit 1
fi
printf '%s\n' "$notes"
