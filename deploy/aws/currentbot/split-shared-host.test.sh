#!/bin/bash
# Offline test of split-shared-host.sh's helpers and of release.sh's compare and secrets as the split uses them, against
# stub aws and doppler. Run: ./split-shared-host.test.sh
set -euo pipefail
cd "$(dirname "$0")"
real_aws=$(command -v aws || true) # before the stubs below shadow it
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/aws" <<'S'
#!/bin/bash
printf '%s\n' "$LIVE"
S
# doppler secrets get KEY --project P --config C --plain: the value of $VAL_<C>, and a newline after it, as the real
# doppler prints one.
cat > "$work/bin/doppler" <<'S'
#!/bin/bash
while [ $# -gt 0 ]; do [ "$1" = --config ] && c=$2; shift; done
v=VAL_$c
printf '%s\n' "${!v}"
S
# curl: Slack's auth.test, which release.sh secrets asks before any write; it accepts the fixture's token.
cat > "$work/bin/curl" <<'S'
#!/bin/bash
cat >/dev/null; echo '{"ok":true}'
S
chmod +x "$work"/bin/*
export PATH="$work/bin:$PATH" DOPPLER_PROJECT=currentbot
aws_() { aws "$@"; }
. ./split-shared-host.lib.sh
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
# required_gap: an optional secret missing is no gap; a required one missing is.
have=$(printf '%s\n' /p/config /p/A)
check "optional secret missing -> no gap" "$(SECRETS=$'A\nOPT' OPTIONAL=OPT required_gap /p "$have")" ""
check "required secret missing -> named" "$(SECRETS=$'A\nB\nOPT' OPTIONAL=OPT required_gap /p "$have")" " B"
check "config missing -> named" "$(SECRETS=A OPTIONAL= required_gap /p /p/A)" " config"
# same_as_prd: the hash dev's host reports against prd's OSO_API_KEY.
oso=$(printf '%s' oso-prd | sha256sum | cut -d' ' -f1)
check "OSO hash equal to prd's -> match" "$(VAL_prd=oso-prd same_as_prd OSO_API_KEY "$oso" 2>&1)" "dev OSO_API_KEY: match (prd's)"
rc=0; msg=$(VAL_prd=oso-new same_as_prd OSO_API_KEY "$oso" 2>&1) || rc=$?
check "OSO hash not prd's -> mismatch, exit 1" "$rc $msg" "1 dev OSO_API_KEY: MISMATCH with prd's"
rc=0; msg=$(VAL_prd=oso-prd same_as_prd OSO_API_KEY "" 2>&1) || rc=$?
check "no hash from the host -> mismatch" "$rc" 1

# The dev stage's write: release.sh --env dev secrets with DOPPLER_CONFIG=dev and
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
*" get-parameter "*) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254 ;;
*" put-parameter "*)
  for a in "$@"; do case "$a" in file://*) req=${a#file://} ;; esac; done
  [ "$(stat -c %a "$req")" = 600 ] || { echo "stub aws: request file not 0600" >&2; exit 98; }
  python3 -c 'import json, os, sys; d = json.load(open(sys.argv[2])); open(os.path.join(sys.argv[1], d["Name"].replace("/", "_")), "w").write(d["Value"])' "$SSMDIR" "$req" ;;
*) echo "stub aws: unexpected $*" >&2; exit 99 ;;
esac
S
chmod +x "$work"/bin2/*
PATH="$work/bin2:$PATH" DLOG="$work/dlog" SSMDIR="$work/ssm" DOPPLER_PROJECT=currentbot DOPPLER_CONFIG=dev \
  DOPPLER_CONFIG_OSO_API_KEY=prd bash ./release.sh --env dev secrets > "$work/secrets.out" 2>&1 || { cat "$work/secrets.out"; fail=1; }
check "dev's OSO_API_KEY is prd's" "$(cat "$work/ssm/_currentbot-dev_OSO_API_KEY")" "v-prd-OSO_API_KEY"
check "dev's SLACK_APP_TOKEN is from dev's config" "$(cat "$work/ssm/_currentbot-dev_SLACK_APP_TOKEN")" "v-dev-SLACK_APP_TOKEN"
check "prd's config was asked for OSO_API_KEY alone" "$(awk '$1 == "prd" {print $2}' "$work/dlog" | sort -u | tr '\n' ' ')" "OSO_API_KEY "
check "no other parameter holds a prd value" "$(grep -l 'v-prd-' "$work"/ssm/* | grep -vc 'OSO_API_KEY$')" 0
check "every parameter was written (each secret and config)" "$(find "$work/ssm" -type f | wc -l | tr -d ' ')" "$(( $(grep -c . modules/bot/secrets.txt) + 1 ))"

# release.sh compare: parameters in $work/cmp/<name with / as _>, Doppler values v-<config>-<key>, config keys in VAL_CFG.
mkdir "$work/bin3" "$work/cmp"
cat > "$work/bin3/aws" <<'S'
#!/bin/bash
n=""; prev=""
for a in "$@"; do [ "$prev" = --name ] && n=$a; prev=$a; done
f="$CMPDIR/${n//\//_}"
[ -f "$f" ] || { echo "An error occurred (ParameterNotFound)" >&2; exit 254; }
case " $* " in *" --output json "*) python3 -c 'import json, sys; print(json.dumps(open(sys.argv[1]).read()))' "$f" ;; *) cat "$f" ;; esac
S
cat > "$work/bin3/doppler" <<'S'
#!/bin/bash
k=$3
while [ $# -gt 0 ]; do [ "$1" = --config ] && c=$2; shift; done
case "$k" in SLACK_HOME_CHANNEL) printf 'C1' ;; SLACK_ALLOW_BOTS) printf 'mentions' ;; [A-Z]*_*) case " $(tr "\n" " " < modules/bot/secrets.txt) " in *"$k"*) printf 'v-%s-%s' "$c" "$k" ;; *) exit 1 ;; esac ;; esac
S
chmod +x "$work"/bin3/*
for k in $(cat modules/bot/secrets.txt); do printf 'v-dev-%s' "$k" > "$work/cmp/_old_$k"; done
printf '# by hand\nSLACK_HOME_CHANNEL=C1\nSLACK_ALLOW_BOTS=mentions\n' > "$work/cmp/_old_config"
cmp_run() { rc=0; out=$(PATH="$work/bin3:$PATH" CMPDIR="$work/cmp" DOPPLER_PROJECT=currentbot DOPPLER_CONFIG=dev COMPARE_PREFIX=/old bash ./release.sh --env dev compare 2>&1) || rc=$?; }
cmp_run
check "compare: all the same -> exit 0" "$rc" 0
check "compare: names a same secret" "$(grep -c '^/old/SLACK_APP_TOKEN same$' <<<"$out")" 1
printf 'v-dev-SLACK_BOT_TOKEN\n' > "$work/cmp/_old_SLACK_BOT_TOKEN"
cmp_run
check "compare: a trailing newline alone is the same value" "$rc $(grep -c '^/old/SLACK_BOT_TOKEN same apart from trailing whitespace$' <<<"$out")" "0 1"
printf 'v-other' > "$work/cmp/_old_SLACK_APP_TOKEN"
rm "$work/cmp/_old_NOTION_API_TOKEN"
printf 'SLACK_HOME_CHANNEL=C1\nSLACK_ALLOW_BOTS=mentions\nCURRENTBOT_EXTRA=1\n' > "$work/cmp/_old_config"
cmp_run
check "compare: a differing secret -> exit 1" "$rc" 1
check "compare: names it DIFFERS" "$(grep -c '^/old/SLACK_APP_TOKEN DIFFERS$' <<<"$out")" 1
check "compare: a missing one not allowed new is named" "$(grep -c '^/old/NOTION_API_TOKEN missing$' <<<"$out")" 1
check "compare: a config key secrets would drop DIFFERS" "$(grep -c 'CURRENTBOT_EXTRA DIFFERS: secrets would drop it' <<<"$out")" 1
check "compare: no value printed" "$(grep -c 'v-' <<<"$out")" 0
rm "$work/cmp/_old_LINEAR_CLIENT_ID"
printf 'v-dev-SLACK_APP_TOKEN' > "$work/cmp/_old_SLACK_APP_TOKEN"
printf 'v-dev-NOTION_API_TOKEN' > "$work/cmp/_old_NOTION_API_TOKEN"
printf 'SLACK_HOME_CHANNEL=C1\nSLACK_ALLOW_BOTS=mentions\n' > "$work/cmp/_old_config"
rc=0; out=$(PATH="$work/bin3:$PATH" CMPDIR="$work/cmp" DOPPLER_PROJECT=currentbot DOPPLER_CONFIG=dev COMPARE_PREFIX=/old COMPARE_NEW_OK="LINEAR_CLIENT_ID" bash ./release.sh --env dev compare 2>&1) || rc=$?
check "compare: a missing one in COMPARE_NEW_OK passes" "$rc $(grep -c '^/old/LINEAR_CLIENT_ID missing (allowed new)$' <<<"$out")" "0 1"
cmp_run
check "compare: the same missing one not allowed fails" "$rc" 1

# Run twice after a failure: the first run's aws fails the third put the way aws-cli 2.37 failed every one
# (ParamValidation, Invalid JSON received); the second skips what the first wrote and writes the rest.
mkdir "$work/bin4" "$work/ssm4"
cat > "$work/bin4/aws" <<'S'
#!/bin/bash
n=""; prev=""
for a in "$@"; do [ "$prev" = --name ] && n=$a; prev=$a; done
case " $* " in
*" describe-instances "*) printf 'i-0\talias/currentbot-dev-secrets\n' ;;
*" get-parameter "*)
  f="$SSMDIR/${n//\//_}"
  [ -f "$f" ] || { echo "An error occurred (ParameterNotFound)" >&2; exit 254; }
  case " $* " in *" --output json "*) python3 -c 'import json, sys; print(json.dumps(open(sys.argv[1]).read()))' "$f" ;; *) cat "$f" ;; esac ;;
*" put-parameter "*)
  c=$(( $(cat "$SSMDIR/.puts" 2>/dev/null || echo 0) + 1 )); echo "$c" > "$SSMDIR/.puts"
  if [ -n "${FAIL_AT:-}" ] && [ "$c" = "$FAIL_AT" ]; then echo "aws: [ERROR]: An error occurred (ParamValidation): Error parsing parameter 'cli-input-json': Invalid JSON received." >&2; exit 252; fi
  for a in "$@"; do case "$a" in file://*) req=${a#file://} ;; esac; done
  python3 -c 'import json, os, sys; d = json.load(open(sys.argv[2])); open(os.path.join(sys.argv[1], d["Name"].replace("/", "_")), "w").write(d["Value"])' "$SSMDIR" "$req" ;;
*) echo "stub aws: unexpected $*" >&2; exit 99 ;;
esac
S
chmod +x "$work"/bin4/*
run4() { rc=0; out=$(PATH="$work/bin4:$work/bin2:$PATH" DLOG="$work/dlog4" SSMDIR="$work/ssm4" DOPPLER_PROJECT=currentbot DOPPLER_CONFIG=dev FAIL_AT=${1:-} bash ./release.sh --env dev secrets 2>&1) || rc=$?; }
run4 3
check "rerun: the first run fails on the third write" "$rc $(grep -c '^wrote ' <<<"$out")" "252 2"
rm -f "$work/ssm4/.puts"
run4
check "rerun: the second run succeeds" "$rc" 0
check "rerun: it skips the two already written" "$(grep -c '^skip: .* already holds this value$' <<<"$out")" 2
check "rerun: it writes the rest and config" "$(grep -c '^wrote ' <<<"$out")" "$(( $(grep -c . modules/bot/secrets.txt) - 2 + 1 ))"
run4
check "rerun: a third run writes nothing" "$(grep -c '^wrote ' <<<"$out") $(grep -c '^skip: ' <<<"$out")" "0 $(( $(grep -c . modules/bot/secrets.txt) + 1 ))"

# The real AWS CLI, where there is one, parses put's request: aimed at a closed local port with dummy keys, it may fail
# to connect but never with ParamValidation, the error aws-cli 2.37 gave a request on a pipe.
if [ -n "$real_aws" ]; then
  echo "real aws: $("$real_aws" --version 2>&1)"
  here=$PWD
  out=$(cd "$work" && env -u AWS_PROFILE AWS_REGION=eu-central-1 PATH="$(dirname "$real_aws"):/usr/bin:/bin" AWS_ACCESS_KEY_ID=x AWS_SECRET_ACCESS_KEY=x AWS_ENDPOINT_URL=http://127.0.0.1:9 AWS_MAX_ATTEMPTS=1 \
    bash -c 'aws_() { aws --region eu-central-1 "$@"; }; _PLAN_DIR=""; eval "$(sed -n "/^private_dir() {/,/^}/p" "$1/../standup/lib.sh")"; eval "$(sed -n "/^put() {/,/^}/p" "$1/release.sh")"; printf v | put /x/y SecureString; echo "put exited $?"' _ "$here" 2>&1 || true)
  # Diagnostic: the first version of this check sourced lib.sh with its output discarded and printed nothing on the
  # runner. Source it the same way, output kept, to show whether that is where it stopped.
  lib=$(cd "$work" && env -u AWS_PROFILE AWS_REGION=eu-central-1 PATH="$(dirname "$real_aws"):/usr/bin:/bin" \
    bash -c '. "$1/../standup/lib.sh"; echo "lib.sh sourced"' _ "$here" 2>&1; echo "rc=$?")
  printf 'lib.sh under the check'"'"'s env: %s\n' "$(tr '\n' ' ' <<<"$lib")"
  check "real aws parses put's request" "$(grep -c ParamValidation <<<"$out")" 0
  [ "$(grep -ciE 'endpoint|connect' <<<"$out")" != 0 ] || printf 'real aws printed:\n%s\n' "$out"
  check "real aws got as far as the network" "$(grep -ciE 'endpoint|connect' <<<"$out" | tr -d ' ' | sed 's/^[1-9][0-9]*$/yes/')" yes
else
  echo "SKIP real aws parses put's request (no aws here)"
fi
exit $fail
