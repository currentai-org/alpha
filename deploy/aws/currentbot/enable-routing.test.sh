#!/bin/bash
# Offline test of enable-routing.sh against a stub doppler, a stub release.sh and a stub step 8: that a run which
# would be refused (no terminal and no APPLY=1, or a config parameter that would lose a setting) is refused before
# anything is written to the store or the parameters, and that the bot's health is polled until healthy within a
# budget rather than read once after a fixed wait.
# Run: ./enable-routing.test.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The script runs its siblings from its own directory, so a copy of it sits beside the stubs.
mkdir -p "$work/bin" "$work/currentbot" "$work/standup"
cp enable-routing.sh "$work/currentbot/"
# doppler: get prints "v" for any key; set is logged as a write.
cat > "$work/bin/doppler" <<'S'
#!/bin/bash
case "$2" in
get)
	# CURRENTBOT_ROUTE_REPOS is in the configs REPOS_IN names, until it is deleted; every other key is everywhere.
	if [ "$3" = CURRENTBOT_ROUTE_REPOS ]; then case " ${REPOS_IN-dev} " in *" $7 "*) ;; *) exit 1 ;; esac; fi
	printf v ;;
delete) echo "doppler delete $3 from $7" >> "$WORK/writes" ;;
set) cat > /dev/null; echo "doppler set ${3%%=*}" >> "$WORK/writes" ;;
esac
S
# sleep: logged, never waited for.
cat > "$work/bin/sleep" <<'S'
#!/bin/bash
echo "$1" >> "$WORK/sleeps"
S
# release.sh: compare prints COMPARE_OUT and exits COMPARE_RC; secrets is logged as a write; status prints the next
# line of STATES each call, then the last one again; env-names has every routing name set.
cat > "$work/currentbot/release.sh" <<'S'
#!/bin/bash
cmd=$3
echo "$cmd" >> "$WORK/calls"
case "$cmd" in
compare) printf '%s\n' "${COMPARE_OUT:-/currentbot-dev/config SLACK_ALLOW_BOTS same}"; exit "${COMPARE_RC:-0}" ;;
secrets) echo "release.sh secrets" >> "$WORK/writes"; echo "ONLY=$ONLY DROP=${CONFIG_DROP_OK:-}" >> "$WORK/secrets" ;;
restart) echo "restart" >> "$WORK/writes" ;;
status)
	n=$(grep -cx status "$WORK/calls")
	IFS=';' read -ra s <<<"$STATES"
	i=$(( n <= ${#s[@]} ? n - 1 : ${#s[@]} - 1 ))
	echo "${s[$i]}"
	echo "newest check: none yet" ;;
env-names) for k in CURRENTBOT_ROUTE_APP_ID TAFEREEL_KEY; do echo "set   $k"; done
	echo "${REPOS_STATE:-set  } CURRENTBOT_ROUTE_REPOS" ;;
run-script) echo "INSTALL=${INSTALL-unset}" >> "$WORK/run-script" ;;
esac
S
cat > "$work/standup/step8-currentbot.sh" <<'S'
#!/bin/bash
echo "step8" >> "$WORK/calls"
echo "APPLY=${APPLY-unset} $*" >> "$WORK/step8"
S
chmod +x "$work/bin/"* "$work/currentbot/"*.sh "$work/standup/step8-currentbot.sh"
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
HEALTHY="state running since 2026-01-01T00:00:00Z, health healthy"
STARTING="state running since 2026-01-01T00:00:00Z, health starting"
ARGS=(-var-file=adopted.tfvars)
# run [VAR=value ...]: enable-routing.sh with stdin from /dev/null (no terminal), as an agent's shell runs it.
run() {
	rm -f "$work/writes" "$work/calls" "$work/sleeps" "$work/secrets" "$work/step8" "$work/run-script"
	rc=0
	out=$(env PATH="$work/bin:$PATH" WORK="$work" AWS_PROFILE=p STATE_BUCKET=b DOPPLER_PROJECT=currentbot \
		DOPPLER_CONFIG=dev ROUTE_REPOS=o/r STATES="$HEALTHY" "$@" \
		bash "$work/currentbot/enable-routing.sh" --env dev "${ARGS[@]}" < /dev/null 2>&1) || rc=$?
	writes=0; [ ! -f "$work/writes" ] || writes=$(wc -l < "$work/writes")
	statuses=0; [ ! -f "$work/calls" ] || statuses=$(grep -cx status "$work/calls" || true)
	waited=0; [ ! -f "$work/sleeps" ] || waited=$(awk "{s+=\$1} END {print s}" "$work/sleeps")
}

run
check "no terminal and no APPLY=1: refused" "$([ "$rc" != 0 ] && echo refused || echo ran)" refused
check "no terminal and no APPLY=1: nothing written" "$writes" 0
check "no terminal and no APPLY=1: says to set APPLY=1" "$(grep -c 'APPLY=1' <<<"$out")" 1

run APPLY=1 COMPARE_RC=1 COMPARE_OUT="/currentbot-dev/config SLACK_HOME_CHANNEL DIFFERS: secrets would drop it"
check "a config that would lose a setting: refused" "$rc" 2
check "a config that would lose a setting: nothing written" "$writes" 0
check "a config that would lose a setting: names it" "$(grep -c 'would lose: SLACK_HOME_CHANNEL' <<<"$out")" 1

run APPLY=1 COMPARE_RC=1 CONFIG_DROP_OK=SLACK_HOME_CHANNEL \
	COMPARE_OUT="/currentbot-dev/config SLACK_HOME_CHANNEL DIFFERS: secrets would drop it"
check "a drop CONFIG_DROP_OK names: goes ahead" "$rc" 0

run APPLY=1 COMPARE_RC=1 COMPARE_OUT="/currentbot-dev/config CURRENTBOT_ROUTE_REPOS DIFFERS: secrets would drop it
/currentbot-dev/CURRENTBOT_ROUTE_APP_ID missing"
check "a dropped CURRENTBOT_ROUTE_REPOS, which the script writes, and a missing route key: goes ahead" "$rc" 0

run APPLY=1 COMPARE_RC=7
check "a compare that cannot run: refused" "$([ "$rc" != 0 ] && echo refused || echo ran)" refused
check "a compare that cannot run: nothing written" "$writes" 0

run APPLY=1 STATES="$STARTING;$STARTING;$HEALTHY"
check "healthy on the third status check: routing on" "$rc" 0
check "healthy on the third status check: says so" "$(grep -c '^routing is on for dev$' <<<"$out")" 1
check "healthy on the third status check: three checks" "$statuses" 3

run APPLY=1 STATES="$STARTING"
check "never healthy: fails" "$rc" 1
check "never healthy: waits the whole budget and no longer" "$waited" 300

run CHECK=1 STATES="$STARTING"
check "CHECK=1: one status check, no waiting" "$statuses:$waited:$rc" "1:0:0"
check "CHECK=1: nothing written" "$writes" 0

run CHECK=1 APPLY=1 INSTALL=1
check "CHECK=1 with APPLY and INSTALL left set: neither reaches the steps" \
	"$rc:$writes:$(cut -d' ' -f1 "$work/step8"):$(cat "$work/run-script")" "0:0:APPLY=unset:INSTALL=unset"

for a in -target=module.bot --target=module.bot -destroy --destroy -destroy=true --destroy=true -replace=x --replace=x; do
	ARGS=(-var-file=adopted.tfvars "$a")
	run APPLY=1
	check "$a: refused before any step" "$rc:$writes:$([ -f "$work/calls" ] && echo ran || echo none)" "2:0:none"
done
ARGS=()
run APPLY=1
check "no adopted.tfvars: refused before any step" "$rc:$writes:$([ -f "$work/calls" ] && echo ran || echo none)" "2:0:none"

ARGS=(off)
run
check "off without APPLY=1: nothing written" "$rc:$writes" "0:0"
run APPLY=1 CHECK=1
check "off with CHECK=1: nothing written" "$rc:$writes" "0:0"

run APPLY=1 STATE_BUCKET= REPOS_STATE=unset
check "off: takes the setting out, writes the config, restarts, in that order" "$(tr '\n' ';' < "$work/writes")" \
	"doppler delete CURRENTBOT_ROUTE_REPOS from dev;release.sh secrets;restart;"
check "off: writes the config parameter alone, and lets only that setting go" "$(xargs < "$work/secrets")" \
	"ONLY=config DROP=CURRENTBOT_ROUTE_REPOS"
check "off: no apply" "$(grep -c step8 "$work/calls" || true)" 0
check "off: says so" "$rc:$(grep -c '^routing is off for dev$' <<<"$out")" "0:1"

run APPLY=1 REPOS_STATE=unset REPOS_IN=
check "off twice: the store has nothing to delete, and it still ends off" "$rc:$(grep -c doppler "$work/writes" || true)" "0:0"

run APPLY=1
check "off, but the bot still has the setting: fails" "$rc" 1
run APPLY=1 REPOS_STATE=unset STATES="$STARTING"
check "off, but the bot never gets healthy: fails" "$rc" 1
run APPLY=1 DOPPLER_CONFIG=dev,shared REPOS_IN="dev shared"
check "off, with the setting in a second config too: refused, nothing written" "$rc:$writes:$(grep -c '/shared also sets' <<<"$out")" "2:0:1"
ARGS=(off -var-file=adopted.tfvars)
run APPLY=1
check "off with tofu arguments: refused, nothing written" "$rc:$writes:$(grep -c 'off takes no other' <<<"$out")" "2:0:1"

exit "$fail"
