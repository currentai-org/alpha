#!/usr/bin/env bash
# The upgrade a self-hoster makes: a stack installed from an older release, with people's data in it,
# moved to a newer build by the README's Upgrade commands. Run from the stack's directory (selfhost/ or
# deploy/) by selfhost.yml's upgrade jobs, which do the install and the upgrade themselves:
#
#   UPGRADE_STATE=dir selfhost-upgrade-walk.sh seed    # on the old release, before the upgrade
#   UPGRADE_STATE=dir selfhost-upgrade-walk.sh check   # on the new build, after it
#
# seed: a guest conversation and a signed-in account's conversation, each with one answered turn, read
#   back over HTTP and recorded in UPGRADE_STATE with a digest of .env.
# check: the new build applied every migration in UPGRADE_JOURNAL (the target's
#   web/drizzle/meta/_journal.json) exactly once, 0049_ip_pepper included, and holds one stored pepper;
#   both conversations read back unchanged with the cookies they had; .env is the old one apart from
#   ALPHA_IMAGE, with no CONTRIBUTION_IP_PEPPER, and web logged that it uses the stored pepper, so the
#   per-address caps are on.
#
# UPGRADE_PROFILES is the compose arguments ("--profile local" for selfhost/). Prints one ok/UPGRADE FAIL
# line per check; exits non-zero on any failure. Needs docker compose, curl, jq and sha256sum, and
# selfhost-walk-lib.sh beside it.
set -euo pipefail

mode=${1:?usage: selfhost-upgrade-walk.sh seed|check}
state=${UPGRADE_STATE:?set UPGRADE_STATE to a directory}
BASE="${UPGRADE_BASE:-http://localhost:${PORT:-3000}}"
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${UPGRADE_PROFILES:-})
mkdir -p "$state"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "UPGRADE FAIL: $*" >&2; exit 1; }
# shellcheck source=.github/selfhost-walk-lib.sh
. "$(dirname "$0")/selfhost-walk-lib.sh"

# env_digest: .env without its ALPHA_IMAGE line, which the deploy/ upgrade changes on purpose.
env_digest() { grep -v '^ALPHA_IMAGE=' .env | sha256sum | cut -d' ' -f1; }
applied() { sql "select count(*) from drizzle.__drizzle_migrations"; }

if [ "$mode" = seed ]; then
	healthy
	pepper_table=$(sql "select coalesce(to_regclass('public.ip_pepper')::text, 'absent')")
	echo "ok   old release: $(applied) migrations applied, ip_pepper table $pepper_table"
	applied > "$state/migrations.before"
	seed_conversations "$state"
	if grep -q '^CONTRIBUTION_IP_PEPPER=..*' .env; then fail ".env already sets CONTRIBUTION_IP_PEPPER; the walk needs an .env from before it"; fi
	env_digest > "$state/env.digest"
	echo "ok   .env recorded, no CONTRIBUTION_IP_PEPPER"
	echo "UPGRADE SEED DONE"
	exit 0
fi

[ "$mode" = check ] || fail "unknown mode $mode"
journal=${UPGRADE_JOURNAL:?set UPGRADE_JOURNAL to the _journal.json of the target build}
healthy
echo "ok   the upgraded stack is healthy: $(dc images web 2>/dev/null | tail -n 1 || true)"

# 1. Every migration once, 0049 among them. drizzle's migrator records each one's journal `when` as
#    created_at, so a count per `when` says how often each ran.
want=$(jq '.entries | length' "$journal")
when=$(jq -r '.entries[] | select(.tag == "0049_ip_pepper") | .when' "$journal")
[ -n "$when" ] || fail "the target journal has no 0049_ip_pepper"
got=$(applied)
echo "note migrations: $(cat "$state/migrations.before") before, $got after, $want in the target journal"
[ "$got" = "$want" ] || fail "$got migrations recorded, the target journal has $want: the upgrade did not migrate"
once=$(sql "select count(*) from drizzle.__drizzle_migrations where created_at = $when")
[ "$once" = 1 ] || fail "0049_ip_pepper is recorded $once times, not once"
dupes=$(sql "select count(*) from (select created_at from drizzle.__drizzle_migrations group by created_at having count(*) > 1) d")
[ "$dupes" = 0 ] || fail "$dupes migrations are recorded more than once"
peppers=$(sql "select count(*) from ip_pepper" 2>&1) || fail "ip_pepper cannot be read: $peppers"
[ "$peppers" = 1 ] || fail "ip_pepper holds $peppers rows, not one"
echo "ok   all $want migrations applied once, 0049_ip_pepper included; ip_pepper holds one pepper"

# 2. Both conversations, as their owners read them before.
check_conversations "$state"

# 3. The old .env boots, and with no CONTRIBUTION_IP_PEPPER the stored pepper turns the caps on.
[ "$(env_digest)" = "$(cat "$state/env.digest")" ] || fail ".env differs from the one the old release ran on"
if grep -q '^CONTRIBUTION_IP_PEPPER=..*' .env; then fail ".env gained a CONTRIBUTION_IP_PEPPER"; fi
logs=$(dc logs --no-color --no-log-prefix web 2>&1)
grep -q 'using a pepper stored in the database, so the per-address caps are on' <<<"$logs" ||
	{ grep '\[ip-hash\]\|\[db-migrate\]' <<<"$logs" >&2 || true; fail "web never said it uses the stored pepper, so the caps may be off"; }
if grep -q 'per-identifier caps DISABLED' <<<"$logs"; then fail "web logged that the per-identifier caps are disabled"; fi
echo "ok   the old .env boots unchanged, and web uses the stored pepper: caps on"
echo "UPGRADE PASS"
