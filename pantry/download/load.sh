#!/usr/bin/env bash
# Load a bundle that pull made into this machine's Docker. Needs Docker, tar and sha256sum (or shasum), and
# no internet. Every hash is checked before Docker is touched.
#
#   bash load.sh [bundle directory]    # the directory this file is in, by default
set -euo pipefail
dir=${1:-$(dirname "${BASH_SOURCE[0]}")}
cd "$dir"
[ -f SHA256SUMS ] || {
	echo "load: $dir has no SHA256SUMS: it is not a bundle, or its pull did not finish" >&2
	exit 1
}
# A list that lost its end would check only what is left of it. Its last line says how many files it names.
count=$(sed -n '$s/^# \([0-9][0-9]*\) files$/\1/p' SHA256SUMS)
hashes=$(grep -E '^[0-9a-f]{64}  [^ ]' SHA256SUMS || true)
if [ -z "$count" ] || [ "$(grep -c . <<<"$hashes")" != "$count" ] ||
	[ "$(wc -l <SHA256SUMS | tr -d ' ')" != $((count + 1)) ]; then
	echo "load: SHA256SUMS is damaged or incomplete; nothing was loaded. Run pull again" >&2
	exit 1
fi
if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
"${sum[@]}" -c - <<<"$hashes" >/dev/null || {
	echo "load: this bundle does not match its SHA256SUMS; nothing was loaded" >&2
	exit 1
}
echo "ok   $count hashes match"

# Only what SHA256SUMS lists goes in, so a file left by an earlier pull does not.
if [ -s IMAGES ]; then
	sed -n 's/^[0-9a-f]\{64\}  images\///p' <<<"$hashes" | tar -C images -cf - -T - | docker load
fi
if [ -d files ]; then
	echo "Model and data files, checked and left where they are:"
	sed -n 's/^[0-9a-f]\{64\}  \(files\/.*\)/  \1/p' <<<"$hashes"
fi
echo "This bundle does not include:"
sed 's/^/  /' NOT-INCLUDED
