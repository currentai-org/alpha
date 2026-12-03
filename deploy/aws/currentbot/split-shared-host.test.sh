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

# same_as_prd: the hash dev's host reports against prd's OSO_API_KEY.
oso=$(printf '%s' oso-prd | sha256sum | cut -d' ' -f1)
check "OSO hash equal to prd's -> match" "$(VAL_prd=oso-prd same_as_prd OSO_API_KEY "$oso" 2>&1)" "dev OSO_API_KEY: match (prd's)"
rc=0; msg=$(VAL_prd=oso-new same_as_prd OSO_API_KEY "$oso" 2>&1) || rc=$?
check "OSO hash not prd's -> mismatch, exit 1" "$rc $msg" "1 dev OSO_API_KEY: MISMATCH with prd's"
rc=0; msg=$(VAL_prd=oso-prd same_as_prd OSO_API_KEY "" 2>&1) || rc=$?
check "no hash from the host -> mismatch" "$rc" 1

# The dev stage's write: release.sh --env dev secrets with DOPPLER_CONFIG=hermes,dev_personal and
# DOPPLER_CONFIG_OSO_API_KEY=prd, against stubs where every config holds every key as v-<config>-<key>.
mkdir "$work/bin2" "$work/ssm"
cat > "$work/bin2/doppler" <<'S'
#!/bin/bash
k=$3
while [ $# -gt 0 ]; do [ "$1" = --config ] && c=$2; shift; done
echo "$c $k" >> "$DLOG"
printf 'v-%s-%s' "$c" "$k"
S
cat > "$work/bin2/aws" <<'S'
#!/bin/bash
case " $* " in
*" describe-instances "*) printf 'i-0\talias/currentbot-dev-secrets\n' ;;
*" put-parameter "*) python3 -c 'import json, os, sys; d = json.load(sys.stdin); open(os.path.join(sys.argv[1], d["Name"].replace("/", "_")), "w").write(d["Value"])' "$SSMDIR" ;;
*) echo "stub aws: unexpected $*" >&2; exit 99 ;;
esac
S
chmod +x "$work"/bin2/*
PATH="$work/bin2:$PATH" DLOG="$work/dlog" SSMDIR="$work/ssm" DOPPLER_PROJECT=currentbot DOPPLER_CONFIG=hermes,dev_personal \
  DOPPLER_CONFIG_OSO_API_KEY=prd bash ./release.sh --env dev secrets > "$work/secrets.out" 2>&1 || { cat "$work/secrets.out"; fail=1; }
check "dev's OSO_API_KEY is prd's" "$(cat "$work/ssm/_currentbot-dev_OSO_API_KEY")" "v-prd-OSO_API_KEY"
check "dev's SLACK_APP_TOKEN is from the first config" "$(cat "$work/ssm/_currentbot-dev_SLACK_APP_TOKEN")" "v-hermes-SLACK_APP_TOKEN"
check "prd's config was asked for OSO_API_KEY alone" "$(awk '$1 == "prd" {print $2}' "$work/dlog" | sort -u | tr '\n' ' ')" "OSO_API_KEY "
check "no other parameter holds a prd value" "$(grep -l 'v-prd-' "$work"/ssm/* | grep -vc 'OSO_API_KEY$')" 0
check "every parameter was written (eleven and config)" "$(find "$work/ssm" -type f | wc -l | tr -d ' ')" 12
exit $fail
