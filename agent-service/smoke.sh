#!/usr/bin/env bash
# Smoke test for the sandbox service: start it locally on the bwrap backend, check /healthz, and run one piece
# of code through /mcp. No model, no token, no network.
#
# Usage:  ./smoke.sh        (AGENT_PY overrides the python; default .venv/bin/python)
# Exit 0 = pass, non-zero = fail.
set -euo pipefail

AS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY="${AGENT_PY:-$AS/.venv/bin/python}"
PORT="${SMOKE_PORT:-8821}"; BASE="http://127.0.0.1:$PORT"
WORK="$(mktemp -d)"; trap 'kill "${APP:-}" 2>/dev/null || true; rm -rf "$WORK"' EXIT
SANDBOX=bwrap; command -v bwrap >/dev/null || { echo "WARN: bwrap not installed; running unsandboxed"; SANDBOX=off; }

( cd "$AS/api" && AGENT_AUTH_DISABLED=1 AGENT_DB_PATH="$WORK/tasks.db" AGENT_SANDBOX_BACKEND=bwrap \
    AGENT_SANDBOX="$SANDBOX" AGENT_RLIMITS="${AGENT_RLIMITS:-0}" AGENT_SCRATCH_ROOT="$WORK" \
    "$PY" -m uvicorn app:app --port "$PORT" --log-level warning ) >"$WORK/app.log" 2>&1 & APP=$!
for _ in $(seq 1 60); do curl -sf "$BASE/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$BASE/healthz" >/dev/null || { echo "FAIL: /healthz never answered"; cat "$WORK/app.log"; exit 1; }

got="$("$PY" "$AS/scripts/mcp_call.py" "$BASE" smoke-1 run_code '{"code": "print(sum(range(4)))"}')" \
  || { echo "FAIL: run_code: $got"; cat "$WORK/app.log"; exit 1; }
if [[ "$got" == *6* ]]; then
  echo "PASS: /healthz answered and run_code printed 6."
else
  echo "FAIL: expected 6, got: $got"; exit 1
fi
