"""Call one tool on a running sandbox service's /mcp endpoint and print the tool's text.

    python scripts/mcp_call.py BASE_URL SESSION TOOL '{"code": "print(1)"}'

Exit 0 when the tool answered, 2 when it answered with an error (the text is printed either way), 1 when the
call itself failed. For the shell checks (smoke.sh, sandbox-test.sh, fly/verify-deploy.sh). BEARER in the env is
sent as the bearer token if set, and MCP_ACCOUNT as X-Agent-Account (a deployment that requires an account wants
"user").
"""

import json
import os
import sys
import urllib.request


def call(base: str, session: str, tool: str, arguments: dict) -> tuple[bool, str]:
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
    headers = {"accept": "application/json, text/event-stream", "content-type": "application/json",
               "mcp-protocol-version": "2025-06-18", "x-agent-session": session}
    if os.environ.get("BEARER"):
        headers["authorization"] = f"Bearer {os.environ['BEARER']}"
    if os.environ.get("MCP_ACCOUNT"):
        headers["x-agent-account"] = os.environ["MCP_ACCOUNT"]
    req = urllib.request.Request(base.rstrip("/") + "/mcp/", data=json.dumps(body).encode(), headers=headers)
    with urllib.request.urlopen(req, timeout=60) as r:
        text = r.read().decode()
    if text.lstrip().startswith("{"):
        msgs = [json.loads(text)]
    else:
        msgs = [json.loads(line[5:]) for line in text.splitlines() if line.startswith("data:") and line[5:].strip()]
    reply = next(m for m in msgs if "id" in m)
    if "error" in reply:
        return True, json.dumps(reply["error"])
    result = reply["result"]
    return bool(result.get("isError")), "".join(c.get("text", "") for c in result.get("content", []))


if __name__ == "__main__":
    try:
        is_error, out = call(sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4]))
    except Exception as e:  # noqa: BLE001 — a shell check reads the exit code and the one line
        print(f"call failed: {e}")
        sys.exit(1)
    print(out)
    sys.exit(2 if is_error else 0)
