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
get) printf v ;;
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
secrets) echo "release.sh secrets" >> "$WORK/writes" ;;
status)
	n=$(grep -cx status "$WORK/calls")
	IFS=';' read -ra s <<<"$STATES"
	i=$(( n <= ${#s[@]} ? n - 1 : ${#s[@]} - 1 ))
	echo "${s[$i]}"
	echo "newest check: none yet" ;;
env-names) for k in CURRENTBOT_ROUTE_APP_ID TAFEREEL_KEY; do echo "set   $k"; done ;;
run-script) ;;
esac
S
cat > "$work/standup/step8-currentbot.sh" <<'S'
#!/bin/bash
echo "step8" >> "$WORK/calls"
S
chmod +x "$work/bin/"* "$work/currentbot/"*.sh "$work/standup/step8-currentbot.sh"
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
HEALTHY="state running since 2026-01-01T00:00:00Z, health healthy"
STARTING="state running since 2026-01-01T00:00:00Z, health starting"
# run [VAR=value ...]: enable-routing.sh with stdin from /dev/null (no terminal), as an agent's shell runs it.
run() {
	rm -f "$work/writes" "$work/calls" "$work/sleeps"
	rc=0
	out=$(env PATH="$work/bin:$PATH" WORK="$work" AWS_PROFILE=p STATE_BUCKET=b DOPPLER_PROJECT=currentbot \
		DOPPLER_CONFIG=dev ROUTE_REPOS=o/r STATES="$HEALTHY" "$@" \
		bash "$work/currentbot/enable-routing.sh" --env dev -var-file=adopted.tfvars < /dev/null 2>&1) || rc=$?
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

exit "$fail"
