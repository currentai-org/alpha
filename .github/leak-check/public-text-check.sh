#!/usr/bin/env bash
# Check text that becomes public history (a commit message, a pull request's title or body) with the
# patterns check-new-lines.sh reads, so a leak is caught where the text is written.
#
#   .github/leak-check/public-text-check.sh [--label NAME] [FILE]   # text from FILE, or stdin when FILE is absent or -
#
# LEAK_CHECK_PATTERNS names the pattern list; CI writes it from a repository secret. A `warn` pattern
# prints and does not fail. allow.tsv is not read: it lists paths, and text has none. A hit prints the
# pattern's name, never the pattern.
# Exit 0 clean or warn only, 1 on a fail-level hit, 2 when it could not run.
set -euo pipefail
export LC_ALL=C

label=text
while [ "${1:-}" = "--label" ]; do
	label=${2:?--label needs a name}
	shift 2
done
src=${1:--}
here=$(cd "$(dirname "$0")" && pwd)
patterns=${LEAK_CHECK_PATTERNS:-$here/forbidden.tsv}
[ -s "$patterns" ] || { echo "public-text-check: no pattern file at $patterns" >&2; exit 2; }
command -v rg > /dev/null || { echo "public-text-check: rg not found" >&2; exit 2; }
rg -P --version > /dev/null 2>&1 || { echo "public-text-check: rg lacks PCRE2" >&2; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
safe=$(printf '%s' "$label" | tr -c 'A-Za-z0-9._-' '_')
if [ "$src" = "-" ]; then cat > "$work/$safe"; else cat -- "$src" > "$work/$safe"; fi

# shellcheck source-path=SCRIPTDIR source=scan-patterns.sh
. "$here/scan-patterns.sh"
rc=0
scan_patterns "$here" "$work" 0 "$patterns" || rc=$?
[ "$rc" -eq 0 ] || exit 2
if [ "$scan_fail" = 1 ]; then
	echo "public-text-check: $label has a fail-level hit above. Write roles instead of names, and leave out local paths and internal hosts." >&2
fi
exit "$scan_fail"
