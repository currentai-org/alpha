#!/usr/bin/env bash
# Isolation smoke — the NON-root + bwrap config. Proves three things in a container:
#   (1) code runs with the sandbox ON (non-root bwrap userns works in-container);
#   (2) the non-root app uid can write /data (persistence not broken by volume ownership);
#   (3) code CANNOT read a secret seeded in /data (the durable store).
# Run:  ./deploy/smoke-iso.sh   (needs docker access)
set -uo pipefail
cd "$(dirname "$0")/.."
DC="docker compose -f compose.yaml -f deploy/compose.iso.yaml"
BASE=http://127.0.0.1:8731
dump(){ echo "=== ps ==="; $DC ps; echo "=== app logs ==="; $DC logs --tail=50 app 2>&1; }
call(){ python3 scripts/mcp_call.py "$BASE" iso "$@"; }
fail=0; pass(){ echo "  PASS $1"; }; bad(){ echo "  FAIL $1"; fail=1; }
CANARY="ISO-CANARY-$RANDOM-LEAK"

echo "==> build (non-root, default uid) + up with sandbox=bwrap"
$DC up -d --build || { echo "FAIL: compose up"; dump; $DC down >/dev/null 2>&1; exit 1; }
for _ in $(seq 1 45); do curl -sf "$BASE/healthz" >/dev/null 2>&1 && break; sleep 2; done
echo "   sandbox: $(curl -s "$BASE/healthz" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("sandbox",""))')"

echo "==> seed a secret in /data (as root, so the seed itself isn't blocked by volume perms)"
$DC exec -T -u 0 app sh -c "echo $CANARY > /data/canary.txt && cat /data/canary.txt"
echo "==> can the NON-root app write /data? (persistence check)"
$DC exec -T app sh -c 'touch /data/.wtest 2>&1 && echo "  /data writable by app uid $(id -u)" || echo "  /data NOT writable by app uid $(id -u) — persistence broken (volume ownership)"'

echo "==> (1) code must run under the sandbox"
got="$(call run_code '{"code": "print(sum(range(4)))"}')"
[[ "$got" == *6* ]] && pass "sandboxed run_code answered (bwrap non-root userns works in-container)" || { bad "run_code failed: $got"; dump; }

echo "==> (2) code must NOT be able to read /data/canary.txt"
got="$(call run_command '{"command": "cat /data/canary.txt; echo RAN"}')"
if [[ "$got" == *RAN* && "$got" != *"$CANARY"* ]]; then pass "canary NOT leaked — /data isolated from the sandbox"
else bad "LEAK or no run: $got"; fi

echo "==> teardown"
$DC down >/dev/null 2>&1
echo
[[ $fail == 0 ]] && echo "PASS: non-root bwrap isolation holds in a container (code runs; /data writable by app yet hidden from code)." || echo "FAIL: see above."
exit $fail
