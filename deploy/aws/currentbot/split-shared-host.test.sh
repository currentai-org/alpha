#!/bin/bash
# Offline test of split-shared-host.sh's choice of dev's Doppler config (split-shared-host.lib.sh), against stub aws and
# doppler: the live token matches no config, one, or both. Run: ./split-shared-host.test.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/aws" <<'S'
#!/bin/bash
printf '%s\n' "$LIVE"
S
# doppler secrets get KEY --project P --config C --plain: the value of $VAL_<C>.
cat > "$work/bin/doppler" <<'S'
#!/bin/bash
while [ $# -gt 0 ]; do [ "$1" = --config ] && c=$2; shift; done
v=VAL_$c
printf '%s' "${!v}"
S
chmod +x "$work"/bin/*
export PATH="$work/bin:$PATH" DOPPLER_PROJECT=currentbot
aws_() { aws "$@"; }
. ./split-shared-host.lib.sh
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
# run LIVE HERMES DEV_PERSONAL: dev_source's stdout, exit status and stderr.
run() {
	local rc=0
	out=$(LIVE=$1 VAL_hermes=$2 VAL_dev_personal=$3 dev_source hermes dev_personal 2>"$work/err") || rc=$?
	err=$(cat "$work/err")
	cat "$work/err" >> "$work/all"
	code=$rc
}

run tok-live tok-other tok-other2
check "0 matches -> refused" "$code" 1
check "0 matches -> names both configs" "$(grep -c 'neither currentbot/hermes nor currentbot/dev_personal' <<<"$err")" 1
check "0 matches -> no source printed" "$out" ""

run tok-live tok-live tok-other
check "1 match (hermes) -> accepted" "$code" 0
check "1 match (hermes) -> hermes first" "$out" "hermes,dev_personal"
check "1 match (hermes) -> says dev_personal must agree" "$(grep -c 'fix currentbot/dev_personal' <<<"$err")" 1

run tok-live tok-other tok-live
check "1 match (dev_personal) -> dev_personal first" "$out" "dev_personal,hermes"
check "1 match (dev_personal) -> says hermes must agree" "$(grep -c 'fix currentbot/hermes' <<<"$err")" 1

run tok-live tok-live tok-live
check "2 matches -> refused" "$code" 1
check "2 matches -> says so" "$(grep -c 'both currentbot/hermes and currentbot/dev_personal' <<<"$err")" 1

check "no token value in any message" "$(grep -c tok- "$work/all")" 0
exit $fail
