#!/usr/bin/env bash
# Compiles the sandbox's two Python package lists into the hashed locks its images install from:
#
#   requirements.in                          -> requirements.txt                          (the service image)
#   deploy/e2b-template/guest-libraries.in   -> deploy/e2b-template/guest-libraries.txt   (the E2B guest image)
#
#   scripts/lock.sh           write both locks (`make lock`)
#   scripts/lock.sh --check   exit 1 and print the difference when a lock doesn't match its list (`make lock-check`)
#
# A lock names every package, indirect ones included, with the hashes of its wheels, and pip refuses anything else.
# A package the list doesn't name must be a week old before it is locked, so that a poisoned release can be found and
# withdrawn first. To take a fix for an indirect package sooner, name it in the list, with a comment saying when to
# drop it. uv keeps a lock's versions and hashes for as long as they fit the list.
#
# The uv release is pinned because releases write the same lock differently. After moving the pin, run `make lock`.
#
# A directory after the options stands in for sandbox/ (lock.test.sh).
set -euo pipefail
UV_VERSION=0.13.16
check=false
[ "${1:-}" != --check ] || { check=true; shift; }
cd "${1:-$(dirname "$0")/..}"

compile() { # compile LIST LOCK
  local named=() name
  while read -r name; do
    named+=(--exclude-newer-package "$name=2100-01-01")
  done < <(sed -nE 's/^([A-Za-z0-9._-]+)(\[[^]]*\])?==.*/\1/p' "$1")
  uv tool run --quiet "uv@$UV_VERSION" pip compile --quiet --universal --python-version 3.14 --generate-hashes --only-binary :all: --no-header \
    --exclude-newer "7 days" "${named[@]}" -o "$2" "$1" > /dev/null
}

stale=0
for list in requirements.in deploy/e2b-template/guest-libraries.in; do
  lock=${list%.in}.txt
  if [ "$check" = false ]; then
    compile "$list" "$lock"
    echo "wrote $lock"
    continue
  fi
  tmp=$(mktemp)
  cp "$lock" "$tmp"
  compile "$list" "$tmp"
  if diff -u --label "$lock" --label "$lock, compiled from $list" "$lock" "$tmp"; then
    echo "ok   $lock matches $list"
  else
    echo "FAIL $lock doesn't match $list. Run \`make lock\` in sandbox/ and commit the result."
    stale=1
  fi
  rm -f "$tmp"
done
exit "$stale"
