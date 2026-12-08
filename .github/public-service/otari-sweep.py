"""Deletes Otari end users older than a guest's session, so the service key's cap on end users keeps room.

Otari keeps every end user a request ever named, with no expiry (its docs/end-users.md), and Alpha names a
guest by its session id. Without a sweep, old guests fill the key's `max_end_users` and every new guest is
refused. A guest's cookie lasts 2 weeks from its last visit (refreshSessionCookie in
web/src/lib/chat/server/auth.ts), so an end user created before that is a session nobody holds any more. One
that comes back is revived by Otari on its next request, with its old counters.

The delete route takes only the service key, with the `end-users:delete` scope: a key declared in
config.yml without `scopes` has it. Each call deletes at most 1,000, so a pass repeats until one deletes none.

    python otari-sweep.py                      # every SWEEP_EVERY_SECONDS, end users older than SWEEP_AGE_SECONDS
    python otari-sweep.py --once               # one pass, then exit non-zero if a call failed
    python otari-sweep.py --once --before ISO  # one pass with this cutoff instead of the age
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

URL = os.environ.get("OTARI_URL", "http://otari:8000").rstrip("/")
KEY = os.environ.get("OTARI_ALPHA_KEY", "")
AGE = int(os.environ.get("SWEEP_AGE_SECONDS", str(14 * 24 * 3600)))
EVERY = int(os.environ.get("SWEEP_EVERY_SECONDS", "3600"))
# A pass that keeps finding end users stops here, so a clock far ahead can't spin forever: 100,000 a pass.
MAX_CALLS = 100


def call(method, path):
    req = urllib.request.Request(URL + path, method=method, headers={"Authorization": f"Bearer {KEY}"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return json.loads(res.read() or b"{}")


def counted():
    """The key's end users against its cap, as `19 of 20`, or `unknown` when Otari won't say."""
    try:
        e = call("GET", "/api/v1/key/budget").get("end_users") or {}
        return f"{e.get('count')} of {e.get('max_end_users')}"
    except (urllib.error.URLError, ValueError, OSError):
        return "unknown"


def sweep(cutoff):
    """Deletes every end user created before `cutoff`; returns how many, or None when a call failed."""
    stamp = cutoff.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    query = urllib.parse.urlencode({"created_before": stamp, "limit": 1000})
    before = counted()
    total = 0
    for _ in range(MAX_CALLS):
        try:
            n = int(call("DELETE", f"/api/v1/end-users?{query}").get("deleted", 0))
        except (urllib.error.URLError, ValueError, OSError) as err:
            print(f"SWEEP FAIL deleting end users created before {stamp}: {err}", flush=True)
            return None
        total += n
        if n == 0:
            break
    print(f"SWEEP deleted {total} end users created before {stamp}; end users {before} before, {counted()} after", flush=True)
    return total


def main(argv):
    if not KEY:
        print("SWEEP FAIL: OTARI_ALPHA_KEY is unset", flush=True)
        return 2
    if "--once" in argv:
        if "--before" in argv:
            cutoff = datetime.fromisoformat(argv[argv.index("--before") + 1].replace("Z", "+00:00"))
        else:
            cutoff = datetime.now(timezone.utc) - timedelta(seconds=AGE)
        return 0 if sweep(cutoff) is not None else 1
    while True:
        sweep(datetime.now(timezone.utc) - timedelta(seconds=AGE))
        time.sleep(EVERY)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
