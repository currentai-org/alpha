#!/usr/bin/env bash
# SEARCH_LOCAL_ONLY with the internet up: a searched guest turn opens no connection from web to any address
# outside the private ranges, and still cites the local Kiwix archive. Run from selfhost/ on the stack the
# local Wikipedia leg installed (--profile kiwix, KIWIX_URL in .env), on a CI runner: it restarts web with
# SEARCH_LOCAL_ONLY=true, counts web's new outbound connections with an iptables chain (through sudo),
# and puts web back as it was on exit.
#
#   ../.github/selfhost-local-only-search-smoke.sh
#
# The counter is proven first: a fetch to a public host from inside web must raise it. Prints one ok/
# LOCAL-ONLY FAIL line per check; exits non-zero on any failure. Needs docker compose, sudo and iptables.
set -euo pipefail

fail() { echo "LOCAL-ONLY FAIL: $*" >&2; exit 1; }
# shellcheck disable=SC2206 # split on purpose: "--profile local" is two arguments
profiles=(${OFFLINE_PROFILES:---profile local --profile kiwix})
dc() { docker compose "${profiles[@]}" "$@"; }
CHAIN=LOCALONLY-COUNT

restore() {
	[ -n "${ips:-}" ] && for ip in $ips; do sudo iptables -D DOCKER-USER -s "$ip" -m conntrack --ctstate NEW -j "$CHAIN" 2>/dev/null || true; done
	sudo iptables -F "$CHAIN" 2>/dev/null || true
	sudo iptables -X "$CHAIN" 2>/dev/null || true
	dc up -d --wait --wait-timeout 300 web >/dev/null 2>&1 || echo "LOCAL-ONLY FAIL: web did not come back without SEARCH_LOCAL_ONLY" >&2
}
trap restore EXIT

SEARCH_LOCAL_ONLY=true dc up -d --wait --wait-timeout 300 web || fail "web did not restart with SEARCH_LOCAL_ONLY=true"
seen=$(dc exec -T web node -e 'console.log(process.env.SEARCH_LOCAL_ONLY ?? "")')
[ "$seen" = true ] || fail "web does not see SEARCH_LOCAL_ONLY=true (it sees '$seen')"
echo "ok   web restarted with SEARCH_LOCAL_ONLY=true"

ips=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$(dc ps -q web)")
[ -n "${ips// /}" ] || fail "web has no container address to count from"
sudo iptables -N "$CHAIN"
for r in "-d 10.0.0.0/8 -j RETURN" "-d 172.16.0.0/12 -j RETURN" "-d 192.168.0.0/16 -j RETURN" "-d 127.0.0.0/8 -j RETURN" "-j RETURN"; do
	# shellcheck disable=SC2086 # each rule is several iptables arguments
	sudo iptables -A "$CHAIN" $r
done
for ip in $ips; do sudo iptables -I DOCKER-USER -s "$ip" -m conntrack --ctstate NEW -j "$CHAIN"; done
# The packet count of the chain's last rule: new connections from web to a public address.
outbound() { sudo iptables -L "$CHAIN" -v -x -n | awk 'END { print $1 }'; }

dc exec -T web node -e 'fetch("https://huggingface.co", { signal: AbortSignal.timeout(8000) }).then((r) => console.log("reached " + r.status), (e) => console.log("blocked " + (e.cause?.code ?? e.name)))'
[ "$(outbound)" -gt 0 ] || fail "a fetch to huggingface.co from web did not raise the counter, so a zero below would prove nothing"
echo "ok   the counter sees web's connections to the internet ($(outbound) from one fetch)"
sudo iptables -Z "$CHAIN"

../.github/selfhost-kiwix-search-smoke.sh || fail "with SEARCH_LOCAL_ONLY=true the turn did not cite the local archive"
n=$(outbound)
[ "$n" -eq 0 ] || fail "with SEARCH_LOCAL_ONLY=true web opened $n connection(s) to the internet during a searched turn"
echo "ok   a searched turn opened no connection to the internet with SEARCH_LOCAL_ONLY=true"
echo "LOCAL-ONLY PASS"
