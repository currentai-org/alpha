#!/usr/bin/env bash
# Turns task routing on for one Currentbot environment, in the order README.md (Releasing) gives for a new secret:
# the store, a secrets run, the step 8 apply that lets the host read the new parameters, and the run script that
# passes them to the bot. Then it checks the running bot has them. Prints names only, never a value.
#
#   AWS_PROFILE=<admin profile> STATE_BUCKET=<state bucket> DOPPLER_PROJECT=<project> DOPPLER_CONFIG=<config> \
#     ROUTE_REPOS=<owner/name,...> deploy/aws/currentbot/enable-routing.sh --env dev [tofu args for step 8]
#
# The store must hold TAFEREEL_KEY and TAFEREEL_DEPLOY_KEY and the routing App's three CURRENTBOT_ROUTE_APP_* keys.
# FROM_READ_APP=1, when the routing App is the organization's read App given issues:write: its GITHUB_APP_* keys are
# copied to CURRENTBOT_ROUTE_APP_* in the first config of DOPPLER_CONFIG first. ROUTE_REPOS is written there as
# CURRENTBOT_ROUTE_REPOS. The apply is limited to this environment (-target) and asks before it changes anything.
#
# To turn it off again, "off" after the environment, with no STATE_BUCKET, ROUTE_REPOS or tofu arguments:
#   AWS_PROFILE=... DOPPLER_PROJECT=... DOPPLER_CONFIG=... APPLY=1 deploy/aws/currentbot/enable-routing.sh --env dev off
# It takes CURRENTBOT_ROUTE_REPOS out of the store and the config parameter and restarts the bot, which then has no
# hand-off tool. The App's keys, the host policy and the run script stay, so turning it on again is the run above.
# Work already handed off is on GitHub and carries on there. "off" without APPLY=1 says what it would do.
#
# CHECK=1 changes nothing: it names what the store holds, shows the plan and the run script's diff, and lists which
# routing names the running bot has. Without it, a run with no terminal needs APPLY=1, and every refusal (APPLY, a
# config that would lose a setting) comes before the first write. Offline test: enable-routing.test.sh.
set -euo pipefail
ENV=""
if [ "${1:-}" = --env ]; then ENV=${2:-}; shift 2 || true; fi
case "$ENV" in dev | prd) ;; *) echo "say --env dev or --env prd" >&2; exit 2 ;; esac
off=0
if [ "${1:-}" = off ]; then
	off=1; shift
	[ $# = 0 ] || { echo "not run: off takes no other arguments, got: $*" >&2; exit 2; }
fi
: "${AWS_PROFILE:?set AWS_PROFILE}"
[ "$off" = 1 ] || : "${STATE_BUCKET:?set STATE_BUCKET}"
: "${DOPPLER_PROJECT:?set DOPPLER_PROJECT}" "${DOPPLER_CONFIG:?set DOPPLER_CONFIG}"
here=$(cd "$(dirname "$0")" && pwd)
check=${CHECK:-0}
# Check mode writes nothing: an APPLY or INSTALL left in the operator's shell must not turn it into a change.
[ "$check" != 1 ] || unset APPLY INSTALL
# Step 8 must see only this environment's target and the adopted variables: a stray -target or -destroy in the
# arguments, or a missing var file, could plan a change (even a destroy) to the other environment's host.
# OpenTofu reads --destroy and -destroy=true as -destroy, so every spelling is refused.
has_vars=0
for a in "$@"; do
	case "${a/#--/-}" in
	-target* | -destroy* | -replace*) echo "not run: $a is not allowed here; the apply is limited to module.bot[\"$ENV\"]" >&2; exit 2 ;;
	-var-file=adopted.tfvars | -var-file=*/adopted.tfvars) has_vars=1 ;;
	esac
done
[ "$off" = 1 ] || [ "$has_vars" = 1 ] || { echo "not run: pass -var-file=adopted.tfvars, the variables step 8 was adopted with" >&2; exit 2; }
first=${DOPPLER_CONFIG%%,*}
ROUTE="CURRENTBOT_ROUTE_APP_ID CURRENTBOT_ROUTE_APP_INSTALLATION_ID CURRENTBOT_ROUTE_APP_PRIVATE_KEY"
TRACKER="TAFEREEL_KEY TAFEREEL_DEPLOY_KEY"

# in_store KEY: whether any config in DOPPLER_CONFIG holds a non-empty KEY. The value stays in this function.
in_store() {
	local c v
	for c in ${DOPPLER_CONFIG//,/ }; do
		v=$(doppler secrets get "$1" --project "$DOPPLER_PROJECT" --config "$c" --plain 2>/dev/null) && [ -n "$v" ] && return 0
	done
	return 1
}

# in_first KEY: whether the first config in DOPPLER_CONFIG, the one FROM_READ_APP copies from and writes to, holds
# a non-empty KEY.
in_first() {
	local v
	v=$(doppler secrets get "$1" --project "$DOPPLER_PROJECT" --config "$first" --plain 2>/dev/null) && [ -n "$v" ]
}

# A stopped or unhealthy container still has its env, so its names alone would read as routing on.
healthy() { printf '%s\n' "$state" | grep -q '^state running .*, health healthy$'; }
# await_healthy: reads the bot's status into state. After a restart the container reads "starting" until its first
# health check passes, up to Docker's 120 s start period and beyond, so status is read every 15 s until healthy or
# 300 s have been waited. Check mode reads it once.
await_healthy() {
	local budget=300 every=15 waited=0
	if [ "$check" = 1 ]; then budget=0; fi
	while :; do
		if [ "$budget" -gt 0 ]; then sleep "$every"; waited=$((waited + every)); fi
		# Mid-restart the container may not exist yet, so a failed read is one more answer that is not healthy.
		state=$("$here/release.sh" --env "$ENV" status 2>&1) || true
		if healthy || [ "$waited" -ge "$budget" ]; then break; fi
		echo "not healthy yet after ${waited}s: $(printf '%s\n' "$state" | head -1)"
	done
}

if [ "$off" = 1 ]; then
	if [ "$check" = 1 ] || [ "${APPLY:-}" != 1 ]; then
		echo "nothing changed. With APPLY=1 and no CHECK, this takes CURRENTBOT_ROUTE_REPOS out of $DOPPLER_PROJECT/$first and" \
			"/currentbot-$ENV/config, then restarts the $ENV bot"
		exit 0
	fi
	# Every config named here is read for the setting, so one left in another would keep hand-offs on.
	for c in ${DOPPLER_CONFIG//,/ }; do
		[ "$c" != "$first" ] || continue
		v=$(doppler secrets get CURRENTBOT_ROUTE_REPOS --project "$DOPPLER_PROJECT" --config "$c" --plain 2>/dev/null) || v=""
		[ -z "$v" ] || { echo "not changed: $DOPPLER_PROJECT/$c also sets CURRENTBOT_ROUTE_REPOS; take it out there first" >&2; exit 2; }
	done
	if in_first CURRENTBOT_ROUTE_REPOS; then
		doppler secrets delete CURRENTBOT_ROUTE_REPOS --project "$DOPPLER_PROJECT" --config "$first" --yes > /dev/null
		echo "took CURRENTBOT_ROUTE_REPOS out of $DOPPLER_PROJECT/$first"
	fi
	ONLY=config CONFIG_DROP_OK="CURRENTBOT_ROUTE_REPOS ${CONFIG_DROP_OK:-}" "$here/release.sh" --env "$ENV" secrets
	"$here/release.sh" --env "$ENV" restart
	await_healthy
	printf '%s\n' "$state"
	healthy || { echo "the $ENV bot is not running and healthy" >&2; exit 1; }
	names=$("$here/release.sh" --env "$ENV" env-names)
	printf '%s\n' "$names" | grep -q '^unset CURRENTBOT_ROUTE_REPOS$' ||
		{ echo "routing is still on for $ENV: the bot has CURRENTBOT_ROUTE_REPOS" >&2; exit 1; }
	echo "routing is off for $ENV"
	exit 0
fi

echo "== store: $DOPPLER_PROJECT/$DOPPLER_CONFIG"
need="$TRACKER"
if [ "${FROM_READ_APP:-}" = 1 ]; then need="$need GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_APP_PRIVATE_KEY"; else need="$need $ROUTE"; fi
lacks=0
for k in $need; do
	if in_store "$k"; then echo "has   $k"; else echo "lacks $k"; lacks=1; fi
done
if [ "${FROM_READ_APP:-}" = 1 ]; then
	# The copy reads the first config only, so the App's keys must be there, not merely somewhere in the list.
	for k in GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_APP_PRIVATE_KEY; do
		in_first "$k" || { echo "lacks $k in $DOPPLER_PROJECT/$first, the config FROM_READ_APP copies from"; lacks=1; }
	done
fi
if [ "${FROM_READ_APP:-}" = 1 ]; then
	# An App id is public; printed so the operator can see which App is about to route.
	echo "App id: $(doppler secrets get GITHUB_APP_ID --project "$DOPPLER_PROJECT" --config "$first" --plain 2>/dev/null || echo unreadable)"
fi
[ "$lacks" = 0 ] || [ "$check" = 1 ] || { echo "not changed: the store lacks a key above" >&2; exit 1; }
[ "$check" = 1 ] || : "${ROUTE_REPOS:?set ROUTE_REPOS, the owner/name repositories routing may open issues in}"

# Every refusal the later steps could make is made here, before the store or a parameter is written: a refusal after
# the writes would leave the store and the parameters changed and the host not.
if [ "$check" != 1 ] && [ ! -t 0 ] && [ "${APPLY:-}" != 1 ]; then
	# Step 8 asks before it applies; with no terminal to ask on, it would stop after the writes below.
	echo "not changed: no terminal to confirm step 8's apply on. Run CHECK=1 to read the plan, then again with APPLY=1" >&2
	exit 3
fi
echo "== parameters against the store (release.sh compare)"
rc=0
cmp=$("$here/release.sh" --env "$ENV" compare) || rc=$?
printf '%s\n' "$cmp"
# Exit 1 is "something differs", which a first run expects (the route keys are new); anything else means it did not run.
[ "$rc" -le 1 ] || [ "$check" = 1 ] || { echo "not changed: release.sh compare failed (exit $rc)" >&2; exit 1; }
# The secrets run below refuses a config parameter that would lose a setting CONFIG_DROP_OK does not name. This
# script writes CURRENTBOT_ROUTE_REPOS itself, so the store lacking it now loses nothing.
drops=$(printf '%s\n' "$cmp" | sed -n "s|^/currentbot-$ENV/config \([A-Za-z0-9_]*\) DIFFERS: secrets would drop it\$|\1|p")
bad=""
for k in $drops; do
	case " CURRENTBOT_ROUTE_REPOS ${CONFIG_DROP_OK:-} " in *" $k "*) ;; *) bad="$bad $k" ;; esac
done
if [ -n "$bad" ] && [ "$check" != 1 ]; then
	echo "not changed: /currentbot-$ENV/config would lose:$bad. Add them to the store, or name them in CONFIG_DROP_OK" >&2
	exit 2
fi
[ -z "$bad" ] || echo "a real run would stop here: /currentbot-$ENV/config would lose:$bad"

if [ "$check" != 1 ]; then
	if [ "${FROM_READ_APP:-}" = 1 ]; then
		for s in ID INSTALLATION_ID PRIVATE_KEY; do
			# Through a pipe: the value is in no process's arguments.
			doppler secrets get "GITHUB_APP_$s" --project "$DOPPLER_PROJECT" --config "$first" --plain |
				doppler secrets set "CURRENTBOT_ROUTE_APP_$s" --project "$DOPPLER_PROJECT" --config "$first" > /dev/null
			echo "copied GITHUB_APP_$s to CURRENTBOT_ROUTE_APP_$s in $DOPPLER_PROJECT/$first"
		done
	fi
	doppler secrets set "CURRENTBOT_ROUTE_REPOS=$ROUTE_REPOS" --project "$DOPPLER_PROJECT" --config "$first" > /dev/null
	echo "set CURRENTBOT_ROUTE_REPOS in $DOPPLER_PROJECT/$first"
	echo "== parameters"
	ONLY="$TRACKER $ROUTE config" "$here/release.sh" --env "$ENV" secrets
fi

echo "== host policy (step 8, $ENV only)"
targets=(-target="module.bot[\"$ENV\"]")
if [ "$check" = 1 ]; then
	# No terminal and no APPLY: plan_apply shows the plan and stops (exit 3) before applying.
	rc=0
	"$here/../standup/step8-currentbot.sh" apply -lock=false "${targets[@]}" "$@" < /dev/null || rc=$?
	[ "$rc" = 0 ] || [ "$rc" = 3 ] || exit "$rc"
else
	"$here/../standup/step8-currentbot.sh" apply "${targets[@]}" "$@"
fi

echo "== run script"
if [ "$check" = 1 ]; then
	"$here/release.sh" --env "$ENV" run-script
else
	INSTALL=1 "$here/release.sh" --env "$ENV" run-script
fi

echo "== the running bot"
await_healthy
printf '%s\n' "$state"
if ! healthy; then
	[ "$check" = 1 ] && { echo "routing is off: the bot is not running and healthy"; exit 0; }
	echo "routing is off: the bot is not running and healthy" >&2
	exit 1
fi
names=$("$here/release.sh" --env "$ENV" env-names | grep -E " (CURRENTBOT_ROUTE_|TAFEREEL_)")
printf '%s\n' "$names"
if printf '%s\n' "$names" | grep -q '^unset'; then
	[ "$check" = 1 ] && { echo "routing is off: the names above are unset"; exit 0; }
	echo "routing is off: a name above is unset" >&2
	exit 1
fi
echo "routing is on for $ENV"
