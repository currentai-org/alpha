#!/usr/bin/env bash
# The opt-in hooks refuse a gitleaks-shaped fake token, in a staged file and in a commit message, in a
# fresh clone that ran the one-line install from CONTRIBUTING.md. The token is assembled at run time,
# so this file holds nothing gitleaks would flag. Needs gitleaks on PATH.
#
#   .githooks/hooks.test.sh
set -euo pipefail

repo=$(git rev-parse --show-toplevel)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone -q --depth 1 "file://$repo" "$work/clone"
cd "$work/clone"
git config core.hooksPath .githooks
git config user.name "hook test"
git config user.email "hook-test@example.invalid"
token="ghp_$(head -c 512 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 36)"

failures=0
refused() { # refused <description> <command...>
	local desc=$1
	shift
	if "$@" > "$work/out" 2>&1; then
		echo "FAIL $desc: the commit went through" >&2
		failures=$((failures + 1))
	else
		echo "ok   $desc"
	fi
	if grep -qF "$token" "$work/out"; then
		echo "FAIL $desc: the output shows the token unredacted" >&2
		failures=$((failures + 1))
	fi
	git reset -q --hard HEAD
}

printf 'GITHUB_TOKEN=%s\n' "$token" > leaked.env
git add leaked.env
refused "a staged file with a fake token is refused" git commit -q -m "add settings"
echo "harmless" > notes.txt
git add notes.txt
refused "a message with a fake token is refused" git commit -q -m "use $token for the release"
echo "harmless" > notes.txt
git add notes.txt
if git commit -q -m "add notes"; then echo "ok   a clean commit goes through"; else echo "FAIL a clean commit was refused" >&2; failures=$((failures + 1)); fi

[ "$failures" -eq 0 ] || exit 1
echo "PASS hooks"
