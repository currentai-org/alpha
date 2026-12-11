# The money-cap-litellm profile's one-shot setup, run against the LiteLLM proxy once it is healthy. LiteLLM
# keeps budgets and keys in its database, not in litellm.yml, so this writes the two rows the cap needs:
#   - the `per-person` budget (MONEY_CAP_USD per MONEY_CAP_LITELLM_PERIOD) that litellm.yml's
#     max_end_user_budget_id puts every person under;
#   - Alpha's key (MONEY_CAP_ALPHA_KEY), so Alpha never holds the master key.
# It runs on every `up` and leaves rows that already match alone, so a changed MONEY_CAP_USD takes effect on
# the next `up`.
import json
import os
import sys
import urllib.error
import urllib.request

BASE = "http://money-cap-litellm:4000"
MASTER = os.environ["LITELLM_MASTER_KEY"]


def call(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(
        BASE + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {MASTER}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


budget = {
    "budget_id": "per-person",
    "max_budget": float(os.environ.get("MONEY_CAP_USD") or "5"),
    "budget_duration": os.environ.get("MONEY_CAP_LITELLM_PERIOD") or "30d",
}
# New on a first `up`; an update when the row is already there.
status, out = call("POST", "/budget/new", budget)
if status != 200:
    status, out = call("POST", "/budget/update", budget)
if status != 200:
    sys.exit(f"money-cap-litellm-init: the per-person budget was refused ({status}): {json.dumps(out)[:300]}")
print(f"money-cap-litellm-init: per-person budget ${budget['max_budget']} every {budget['budget_duration']}")

alpha_key = os.environ["MONEY_CAP_ALPHA_KEY"]
status, _ = call("GET", "/key/info?key=" + alpha_key)
if status != 200:
    status, out = call("POST", "/key/generate", {"key": alpha_key, "key_alias": "alpha"})
    if status != 200:
        sys.exit(f"money-cap-litellm-init: Alpha's key was refused ({status}): {json.dumps(out)[:300]}")
print("money-cap-litellm-init: Alpha's key is in place")
