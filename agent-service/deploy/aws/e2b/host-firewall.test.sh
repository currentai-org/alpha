#!/usr/bin/env bash
# The E2B host firewall (host-config.sh) re-runs every 30 minutes under State Manager. This runs it once, then 30 more
# times while a sampler reads the two chains as fast as it can, and fails if a re-run ever leaves the metadata
# (POTLUCK_IMDS) or guest (POTLUCK_GUEST) chain with anything but its full rule set, or adds a second jump to either.
#
#   sudo agent-service/deploy/aws/e2b/host-firewall.test.sh [host-config.sh]
#
# Needs root and iptables, and changes the current network namespace's filter table: run it on a CI runner or in a
# throwaway container (--privileged), never on a host you care about.
set -euo pipefail
src=${1:-$(dirname "$0")/host-config.sh}
work=$(mktemp -d)
trap 'kill "${sampler:-}" 2>/dev/null || true; rm -rf "$work"' EXIT

# The firewall is the script host-config.sh writes between its FW markers.
sed -n "/^cat > \/usr\/local\/sbin\/e2b-host-firewall <<'FW'$/,/^FW$/p" "$src" | sed '1d;$d' > "$work/fw"
[ -s "$work/fw" ] || { echo "no firewall script found in $src" >&2; exit 1; }

# What a host has before the firewall runs: Docker's DOCKER-USER chain, and the SSM agent's cgroup, which the
# cgroup match resolves when the rule is added.
iptables -w -N DOCKER-USER 2>/dev/null || true
path=$(grep -o -- '--path [^ ]*' "$work/fw" | head -n 1 | cut -d' ' -f2)
mkdir -p "/sys/fs/cgroup/$path"

count() { iptables -w -S "$1" 2>/dev/null | grep -c '^-A' || true; }
snapshot() { for c in POTLUCK_IMDS POTLUCK_GUEST OUTPUT DOCKER-USER; do iptables -w -S "$c"; done; }

bash "$work/fw"
snapshot > "$work/first"
imds=$(count POTLUCK_IMDS) guest=$(count POTLUCK_GUEST)
[ "$imds" -ge 2 ] && [ "$guest" -ge 2 ] || { echo "first run left IMDS $imds rules, guest $guest" >&2; exit 1; }
[ "$(grep -c -- '-j POTLUCK_IMDS' "$work/first")" = 1 ] || { echo "OUTPUT jump count is not 1" >&2; exit 1; }
[ "$(grep -c -- '-j POTLUCK_GUEST' "$work/first")" = 1 ] || { echo "DOCKER-USER jump count is not 1" >&2; exit 1; }

: > "$work/seen"
while :; do echo "$(count POTLUCK_IMDS) $(count POTLUCK_GUEST)" >> "$work/seen"; done &
sampler=$!
for _ in $(seq 1 30); do bash "$work/fw"; done
kill "$sampler"
wait "$sampler" 2>/dev/null || true

samples=$(wc -l < "$work/seen")
bad=$(grep -vc "^$imds $guest\$" "$work/seen" || true)
snapshot > "$work/after"
echo "30 re-runs, $samples samples of both chains (want $imds and $guest rules), $bad short"
if [ "$bad" != 0 ]; then
	echo "a re-run left a chain short; counts seen:" >&2
	sort "$work/seen" | uniq -c >&2
	exit 1
fi
[ "$samples" -ge 30 ] || { echo "the sampler read the chains only $samples times" >&2; exit 1; }
diff "$work/first" "$work/after" || { echo "the rule set after 30 re-runs differs from the first run's" >&2; exit 1; }
echo "ok: the rules after 30 re-runs match the first run, and no sample saw a chain short"
