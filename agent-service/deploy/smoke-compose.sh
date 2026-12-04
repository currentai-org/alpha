#!/usr/bin/env bash
# Local compose smoke — proves the containerized service answers and runs code through /mcp.
# Run from a docker-capable shell:   ./deploy/smoke-compose.sh
# Leaves the stack UP on success so it doubles as a local demo. Dumps container logs on any failure.
set -uo pipefail
cd "$(dirname "$0")/.."
DC="docker compose"
BASE=http://127.0.0.1:8731
dump(){ echo "=== compose ps ==="; $DC ps; echo "=== app logs ==="; $DC logs --tail=40 app 2>&1; }

echo "==> build + up (detached)"
$DC up -d --build || { echo "FAIL: compose up errored"; dump; exit 1; }

echo "==> wait for app health (up to 90s)"
ok=""
for _ in $(seq 1 45); do
  curl -sf "$BASE/healthz" >/dev/null 2>&1 && { ok=1; break; }
  sleep 2
done
[[ -n "$ok" ]] || { echo "FAIL: app never became healthy"; dump; exit 1; }
echo "   healthz: $(curl -s "$BASE/healthz")"

echo "==> run_code through /mcp"
got="$(python3 scripts/mcp_call.py "$BASE" smoke-compose run_code '{"code": "print(sum(range(4)))"}')"
echo "   answer: $got"
if [[ "$got" == *6* ]]; then
  echo "PASS: containerized smoke green (run_code printed 6)."
  echo "  stack is UP — try: curl localhost:8731/healthz   |   stop: docker compose down"
  exit 0
else
  echo "FAIL: expected 6"; dump; exit 1
fi
