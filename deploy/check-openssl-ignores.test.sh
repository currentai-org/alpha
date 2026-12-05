#!/usr/bin/env bash
# Checks deploy/check-openssl-ignores.sh with faked node OpenSSL versions: once node reports the marked
# version or later, the ignores must go and the check fails. Run by ci.yml, since image.yml runs only on main.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf '%s\n' 'ignore:' '  # node-openssl-below: 3.5.10 · test' '  - vulnerability: CVE-0000-0001' '    package:' '      name: libssl3t64' > "$dir/marked.yaml"
echo 'ignore: []' > "$dir/none.yaml"
failures=0
# $1 case name, $2 expected exit code, $3 faked version, $4 config.
expect() {
	local code
	OPENSSL_VERSION="$3" GRYPE_CONFIG="$4" deploy/check-openssl-ignores.sh > "$dir/out" 2>&1
	code=$?
	if [ "$code" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1 (exit $code, wanted $2)"; cat "$dir/out"; failures=$((failures + 1)); fi
}
expect "node on OpenSSL 3.5.9 keeps the marked ignores" 0 3.5.9 "$dir/marked.yaml"
expect "node on OpenSSL 3.5.10 fails while the ignores remain" 1 3.5.10 "$dir/marked.yaml"
expect "node on OpenSSL 3.6.0 fails while the ignores remain" 1 3.6.0 "$dir/marked.yaml"
expect "a version with a +quic suffix is read" 1 "3.5.10+quic" "$dir/marked.yaml"
expect "an unreadable version fails" 1 "garbage" "$dir/marked.yaml"
expect "with no marked ignores any version passes" 0 3.6.0 "$dir/none.yaml"
OPENSSL_VERSION=3.5.10 GRYPE_CONFIG="$dir/marked.yaml" deploy/check-openssl-ignores.sh 2> "$dir/err" >/dev/null
if grep -q 'CVE-0000-0001' "$dir/err"; then
	echo "ok   the failure names the entries to remove"
else
	echo "FAIL the failure does not name the entries"
	failures=$((failures + 1))
fi
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
