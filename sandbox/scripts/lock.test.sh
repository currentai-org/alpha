#!/usr/bin/env bash
# lock.sh --check passes on the committed locks and fails when a list changes without its lock.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "${dir:?}"' EXIT
failures=0

fresh() { # a copy of the committed lists and locks
  mkdir -p "$dir/deploy/e2b-template"
  cp "$here"/../requirements.{in,txt} "$dir/"
  cp "$here"/../deploy/e2b-template/guest-libraries.{in,txt} "$dir/deploy/e2b-template/"
}

expect() { # expect NAME EXIT TEXT
  local rc=0
  "$here/lock.sh" --check "$dir" > "$dir/log" 2>&1 || rc=$?
  if [ "$rc" = "$2" ] && grep -qF -- "$3" "$dir/log"; then
    echo "ok   $1"
    grep -E '^(FAIL|[-+][a-z])' "$dir/log" | sed 's/^/       /'
  else
    echo "FAIL $1: exit $rc"
    cat "$dir/log"
    failures=$((failures + 1))
  fi
}

fresh
expect "the committed locks match their lists" 0 "ok   requirements.txt matches requirements.in"
sed -i.bak 's/^circuitbreaker==.*/circuitbreaker==2.1.0/' "$dir/requirements.in"
expect "a pin changed in requirements.in alone is refused" 1 "FAIL requirements.txt doesn't match requirements.in"
fresh
sed -i.bak '/^tabulate==/d' "$dir/deploy/e2b-template/guest-libraries.in"
expect "a package dropped from guest-libraries.in alone is refused" 1 "FAIL deploy/e2b-template/guest-libraries.txt doesn't match"
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
echo "all cases pass"
