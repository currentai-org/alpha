#!/usr/bin/env bash
# Whether a change only moves the release version, which is what a version-bump pull request does. Such a
# change runs the same code main's last full run already walked, so selfhost.yml skips its walks for it.
# A change is version-only when the version in .release-please-manifest.json differs between BASE and HEAD
# and every changed file, CHANGELOG.md aside, is identical once the old version string is replaced by the
# new one. Anything it cannot read or decide counts as a full change.
#   .github/scripts/version-only.sh <base-sha> <head-sha>   (both commits fetched)
# Prints version_only=true or version_only=false, the reason on stderr, and always exits 0.
set -uo pipefail
base=${1:-} head=${2:-}
say() { echo "version_only=$1"; echo "$2" >&2; exit 0; }
[ -n "$base" ] && [ -n "$head" ] || say false "no base or head commit given"
old=$(git show "$base:.release-please-manifest.json" 2> /dev/null | jq -r '."." // empty' 2> /dev/null)
new=$(git show "$head:.release-please-manifest.json" 2> /dev/null | jq -r '."." // empty' 2> /dev/null)
[ -n "$old" ] && [ -n "$new" ] || say false "could not read the version on both sides"
[ "$old" != "$new" ] || say false "the version is $new on both sides"
files=$(git diff --no-renames --name-only "$base" "$head" 2> /dev/null) || say false "could not diff $base..$head"
[ -n "$files" ] || say false "no file changed"
while IFS= read -r f; do
	if [ "$f" = CHANGELOG.md ]; then
		git cat-file -e "$head:$f" 2> /dev/null || say false "$f was deleted"
		continue
	fi
	# A trailing x keeps trailing newlines, which command substitution would drop.
	a=$(git show "$base:$f" 2> /dev/null && echo x) || say false "$f is new"
	b=$(git show "$head:$f" 2> /dev/null && echo x) || say false "$f was deleted"
	modes=$(git diff --raw --no-renames "$base" "$head" -- "$f" | awk '{print $1, $2}')
	[ "${modes%% *}" = ":${modes##* }" ] || say false "$f changes its mode"
	# Fixed-string replacement, so the dots in a version are not read as patterns.
	[ "${a//"$old"/"$new"}" = "$b" ] || say false "$f changes more than the version"
done <<< "$files"
say true "only the version moved, $old to $new"
