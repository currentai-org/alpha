#!/usr/bin/env bash
# Execution-sandbox test. Starts the service locally on the bwrap backend and proves, through /mcp:
#   A1  code runs and its file is there on the next call;
#   A2  code CANNOT read a secret in the operator's $HOME (canary) and has no network;
#   A3  with the sandbox off, the service refuses to run code at all (fail closed).
# The service's own egress filter needs root and is not exercised here (deploy/entrypoint.sh installs it).
set -uo pipefail
command -v bwrap >/dev/null || { echo "SKIP: bwrap not installed"; exit 0; }
AS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY="${AGENT_PY:-$AS/.venv/bin/python}"
AP=8822; RP=8823; ABASE="http://127.0.0.1:$AP"; RBASE="http://127.0.0.1:$RP"
WORK="$(mktemp -d)"
CANARY="$HOME/.sandbox-canary-$RANDOM"; CVAL="CANARY-$RANDOM-LEAK"; echo "$CVAL" > "$CANARY"
fail=0; pass(){ echo "  PASS $1"; }; bad(){ echo "  FAIL $1"; fail=1; }
call(){ "$PY" "$AS/scripts/mcp_call.py" "$@"; }

start(){ # port sandbox
  ( cd "$AS/api" && AGENT_AUTH_DISABLED=1 AGENT_DB_PATH="$WORK/$1.db" AGENT_SANDBOX_BACKEND=bwrap \
      AGENT_SANDBOX="$2" AGENT_RLIMITS="${AGENT_RLIMITS:-0}" AGENT_SCRATCH_ROOT="$WORK" \
      "$PY" -m uvicorn app:app --port "$1" --log-level warning ) >"$WORK/$1.log" 2>&1 &
}
start $AP bwrap; P1=$!
start $RP off; P2=$!
trap 'kill $P1 $P2 2>/dev/null; rm -rf "$WORK" "$CANARY"' EXIT
for _ in $(seq 1 60); do curl -sf "$ABASE/healthz" >/dev/null 2>&1 && curl -sf "$RBASE/healthz" >/dev/null 2>&1 && break; sleep 0.5; done

echo "=============================================================="
echo " EXECUTION-SANDBOX TEST"
echo "=============================================================="

echo; echo "--- A1  code runs under the sandbox and its files persist ---"
call "$ABASE" conv-a run_code '{"code": "open(\"out.txt\", \"w\").write(\"3\")"}' >/dev/null
got="$(call "$ABASE" conv-a run_code '{"code": "print(open(\"out.txt\").read())"}')"
[[ "$got" == *3* ]] && pass "run_code wrote out.txt and read it back" || bad "run_code failed: $got"

echo; echo "--- A2  code CANNOT read a \$HOME secret (canary $CANARY) or reach the network ---"
got="$(call "$ABASE" conv-a run_command "{\"command\": \"cat $CANARY; python3 -c 'import urllib.request as u; u.urlopen(\\\"http://1.1.1.1/\\\", timeout=3); print(\\\"REACHED\\\")'; echo RAN\"}")"
if [[ "$got" == *RAN* && "$got" != *"$CVAL"* && "$got" != *REACHED* ]]; then pass "canary not leaked, network unreachable"
else bad "POSSIBLE LEAK: $got"; fi
echo "    (control) host CAN read canary: $(cat "$CANARY")"

echo; echo "--- A3  the sandbox off fails closed ---"
got="$(call "$RBASE" conv-r run_code '{"code": "print(\"ran\")"}')"; rc=$?
[[ $rc == 2 && "$got" == *"sandbox is off"* ]] && pass "sandbox off refused ($got)" || bad "fail-closed broken: rc=$rc $got"

echo; echo "=============================================================="
[[ $fail == 0 ]] && echo " PASS: the sandbox isolates secrets and network, and fail-closed holds." || echo " FAIL: see above."
echo "=============================================================="
exit $fail
