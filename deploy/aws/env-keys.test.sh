#!/usr/bin/env bash
# Checks deploy/aws/env-keys.py, the key choice behind stack.sh env: a hosted config needs no MODEL_ALLOWLIST
# (the app reads the committed picker there), a self-host config still does, and the host's own keys are
# dropped. Run by ci.yml.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
base='"PUBLIC_ORIGIN":"https://alpha.example.org","BETTER_AUTH_SECRET":"s","CONTRIBUTION_IP_PEPPER":"p","OPENAI_BASE_URL":"https://llm.example.org/v1","OPENAI_API_KEY":"k","DATABASE_URL":"postgres://db.example.org/a","VERCEL_ENV":"preview"'
echo "{$base,\"ALPHA_EDITION\":\"hosted\",\"DEPLOY_ENV\":\"preview\"}" > "$dir/hosted.json"
echo "{$base,\"ALPHA_EDITION\":\"hosted\"}" > "$dir/hosted-no-deploy-env.json"
echo "{$base}" > "$dir/selfhost.json"
echo "{$base,\"MODEL_ALLOWLIST\":\"m1,m2\"}" > "$dir/selfhost-with-list.json"
failures=0
# $1 case name, $2 expected exit code, $3 values file, $4 KEYS.
expect() {
	local code
	IMAGE=ghcr.io/example/alpha@sha256:0 KEYS="$4" DB_MODE=external FILES_MODE=external \
		python3 env-keys.py web.keys "$3" > "$dir/out" 2> "$dir/err"
	code=$?
	if [ "$code" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1 (exit $code, wanted $2)"; cat "$dir/err"; failures=$((failures + 1)); fi
}
expect "a hosted preview config without MODEL_ALLOWLIST is written" 0 "$dir/hosted.json" all
expect "a hosted edition with no DEPLOY_ENV still needs MODEL_ALLOWLIST" 1 "$dir/hosted-no-deploy-env.json" all
expect "a self-host config without MODEL_ALLOWLIST is refused" 1 "$dir/selfhost.json" all
if grep -q 'missing: MODEL_ALLOWLIST' "$dir/err"; then
	echo "ok   the refusal names MODEL_ALLOWLIST"
else
	echo "FAIL the refusal does not name MODEL_ALLOWLIST"
	failures=$((failures + 1))
fi
expect "a self-host config with MODEL_ALLOWLIST is written" 0 "$dir/selfhost-with-list.json" ""
if grep -qx 'MODEL_ALLOWLIST=m1,m2' "$dir/out"; then
	echo "ok   its MODEL_ALLOWLIST is carried"
else
	echo "FAIL MODEL_ALLOWLIST was not carried"
	failures=$((failures + 1))
fi
expect "the hosted config again, to read what it wrote" 0 "$dir/hosted.json" all
if grep -q '^VERCEL_ENV=' "$dir/out"; then echo "FAIL a host-owned key (VERCEL_ENV) was written"; failures=$((failures + 1)); else echo "ok   host-owned keys are dropped"; fi
if grep -qx 'ALPHA_IMAGE=ghcr.io/example/alpha@sha256:0' "$dir/out"; then
	echo "ok   the image digest is written"
else
	echo "FAIL no ALPHA_IMAGE line"
	failures=$((failures + 1))
fi
[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
