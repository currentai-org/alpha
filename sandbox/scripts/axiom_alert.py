#!/usr/bin/env python3
"""Query the agent-service Axiom dataset on a window and post alerts to Slack.

api/logsink.py made failures RECORDABLE. This makes them NOTICED. Without it, "we have
observability" still means a person decides to go and look, which is the same dependency the sink
was built to remove.

WHY THIS LIVES HERE AND NOT IN web/. The web app has its own alerter (`scripts/axiom-alert.mjs`).
This one is separate so the sandbox service's checks ship with that service rather than with the
web app. The delivery shape below is identical to that script's, so the two can be merged
without reconciling anything.

WHY POLL RATHER THAN USE AXIOM'S NOTIFIERS: the Slack target is a Workflow trigger, which validates the POST body
against the variables the workflow declares and rejects anything else, so Axiom's native Slack
notifier fails with an input validation error in the channel. The one Axiom feature that would fix
it, customWebhook, is plan-gated for us. So anything we control posts {"text": ...} itself.

  scripts/axiom_alert.py [--window 30m] [--dry-run] [--force CHECK]

--force posts the named check's alert, marked as a test, whatever the reading. It proves the
channel receives what a real trip would send (.github/workflows/sandbox-alert.yml dispatches it).

Env: AXIOM_QUERY_TOKEN (required — a QUERY token; the ingest token the service writes with cannot
read), AXIOM_DATASET (default agent-service), SLACK_ALERT_WEBHOOK (required unless --dry-run),
AGENT_HEALTHZ_URL (optional; enables the sink-drop check).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

AXIOM_API = "https://api.axiom.co/v1/datasets/_apl?format=legacy"


def _args():
    p = argparse.ArgumentParser()
    p.add_argument("--window", default="30m", help="Axiom relative window, e.g. 30m / 6h")
    p.add_argument("--dry-run", action="store_true", help="print what would be posted; post nothing")
    p.add_argument("--force", action="append", default=[], metavar="CHECK",
                   help="post this check's alert as a test whatever its reading (repeatable)")
    p.add_argument("--sink-state", metavar="FILE",
                   help="where the last run's log sink problems are kept, so each is posted once (see main)")
    return p.parse_args()


# Every threshold is deliberately above 1 where it can be. A single failure is noise, and an alert
# that fires on noise gets muted — at which point the whole exercise is worse than nothing, because
# now there is a muted channel that looks like coverage. Every check here is an "over" check; the
# "under" branch in main() is machinery kept for a future one, and VOLUME_APL below says why the only
# under-check this file ever had was removed rather than retuned.
#
# Every check reads an event that code on this branch still emits: `sandbox.pool` and `sandbox.host_busy`
# come from api/app.py and api/sandbox_e2b.py. The agent-mode run checks (judge, rejected, capped, orphaned)
# went when agent mode did, since nothing writes `run.*` events any more and a check on a silent event
# reads ok forever.
def checks(dataset: str, window: str) -> list[dict]:
    d = f"['{dataset}']"
    return [
        {
            # `sandbox.pool` is one line per E2B slot per minute (api/app.py `_sandbox_pool_loop`), with the
            # slot's running sandboxes and E2B_SLOT_CAPACITY. A host past 80% has little room for a burst, and a full
            # one answers every new conversation "the sandbox host is full". Threshold 3 readings means at least
            # three minutes at or above 80%, not one passing spike. With E2B_SLOT_CAPACITY unset (0) no line
            # qualifies, so this check is silent by design until a deployment names its host's size.
            "key": "sandbox-host-near-full",
            "label": "E2B sandbox host readings at 80% or more of its capacity",
            "mode": "over",
            "threshold": 3,
            "apl": f"{d} | where event == 'sandbox.pool' and capacity > 0 and running * 5 >= capacity * 4 "
                   f"| summarize count()",
            "runbook": "Read `fly_app`, `slot`, `running` and `capacity` on these `sandbox.pool` events; the dataset "
                       "holds develop and production together, so `fly_app` says which. Running sandboxes pause "
                       "after ten idle minutes, so a host that stays high has many live conversations: "
                       "`sandbox.account_cap` events name an account (a hash) pressing the per-account limit. "
                       "Add a host (E2B_SLOTS, CUR-4529) before people see 'the sandbox host is full'.",
        },
        {
            # A person turned away because the host was full (api/sandbox_e2b.py `connect`). A connect
            # waits up to E2B_BUSY_WAIT_SECS for a slot and logs one line when it is done: `waited` got a
            # sandbox after waiting, which is not a refusal; `gave_up` waited the whole bound; `refused` did not wait.
            # Three is well past a lone blip. This needs no capacity setting, so it covers a deployment whose size is
            # not named.
            "key": "sandbox-host-refusing",
            "label": "code sandboxes refused because the E2B host is full",
            "mode": "over",
            "threshold": 3,
            "apl": f"{d} | where event == 'sandbox.host_busy' and outcome != 'waited' | summarize count()",
            "runbook": "People are being told 'the sandbox host is full right now'. Read `fly_app` on these events "
                       "for the deployment, then `sandbox.pool` for how full each slot is and `sandbox.account_cap` "
                       "for one account holding many. Add a host (E2B_SLOTS) or take down what is filling it.",
        },
    ]


# VOLUME IS A QUALIFIER, NOT AN ALERT.
#
# There is no "under" check for silence. On low-traffic deployments zero sandbox calls in a day is the ordinary
# state rather than an incident, and this script runs every 30 minutes, so a 24h silence alarm would
# post the same alert dozens of times for one quiet day: an alert that fires on noise gets muted.
#
# Every check above is an "over" check, so on an empty dataset it reports ok while having tested
# nothing. Volume therefore annotates their result lines instead of paging anyone, and nothing reaches
# Slack for quiet traffic.
#
# "The service or the ingest token is down" is covered by the sink check in main(), which reads /healthz
# rather than the dataset and catches a disabled sink, failed POSTs and an unreachable app. What
# genuinely cannot be detected at low volume is "the sandbox path broke and nobody noticed", because it is
# indistinguishable from nobody having tried. Restoring an under-check needs a baseline where zero is
# surprising; the trigger for that is a floor on expected volume, not a smaller threshold here.
#
# The count is `sandbox_mcp.call`, one line per tool call the chat makes into a code sandbox
# (api/sandbox_mcp.py), because that is the traffic the checks above are about.
VOLUME_APL = "| where event == 'sandbox_mcp.call' | summarize count()"


def run_query(token: str, apl: str, window: str) -> int:
    body = json.dumps({"apl": apl, "startTime": f"now-{window}", "endTime": "now"}).encode()
    req = urllib.request.Request(AXIOM_API, data=body, method="POST")
    req.add_header("authorization", f"Bearer {token}")
    req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.load(r)
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:200]
        hint = " (a token with INGEST scope cannot query — this needs a QUERY token)" if e.code == 403 else ""
        raise RuntimeError(f"Axiom HTTP {e.code}{hint}: {detail}") from None
    # `summarize count()` lands in the aggregation buckets. The shape varies by query form, so read
    # defensively and treat "no rows" as zero rather than as an error.
    #
    # Because every check is "over", a misread-to-zero is silent — a parse that breaks on an Axiom
    # response-shape change would look exactly like a clean window. The volume qualifier is the partial
    # cover: it reads through this same function, so the same misread prints NO DATA over every check,
    # which at least says the numbers are not to be trusted. Partial, not a substitute for noticing the
    # shape changed.
    total = (((data.get("buckets") or {}).get("totals") or [{}])[0].get("aggregations") or [{}])[0].get("value")
    return int(total) if isinstance(total, (int, float)) else len(data.get("matches") or [])


def sink_dropped(healthz_url: str) -> list[str]:
    """Read logsink counters from /healthz rather than from the dataset.

    A sink that is dropping records cannot report its own drops through the channel it is dropping
    them from. Any check for this that queries the dataset is asking the broken thing whether it is
    broken, so this one goes around it."""
    out = []
    # Two attempts, and the first one exists to absorb a COLD START rather than to be lucky. The app
    # runs with Fly autostop: with no traffic the machine is stopped, and this request is what wakes it.
    # A wake can outrun a single short timeout, which would page a person to report that an idle app
    # was idle: an alert that teaches people to ignore the channel. The second attempt is against a
    # machine the first one already started.
    h = None
    for attempt in (1, 2):
        try:
            with urllib.request.urlopen(healthz_url, timeout=45) as r:
                h = json.load(r)
            break
        except Exception as e:                                          # noqa: BLE001
            if attempt == 2:
                return [f"could not read {healthz_url} on two attempts: {type(e).__name__}. "
                        f"A cold start was already allowed for, so this is the app being unreachable "
                        f"rather than merely asleep."]
            time.sleep(5)
    s = h.get("logsink") or {}
    if not s:
        out.append(f"{healthz_url} reports no `logsink` field — the running build predates the sink "
                   f"(build {h.get('build', '?')}), so this dataset is not being written to at all.")
        return out
    if not s.get("enabled"):
        out.append(f"logsink disabled on {healthz_url} — AXIOM_TOKEN is unset on that app.")
    if s.get("dropped"):
        out.append(f"logsink dropped {s['dropped']} record(s) on {healthz_url} — the queue "
                   f"(AXIOM_MAX_QUEUE) overran, so the dataset is missing events and every count "
                   f"above is a floor, not a total.")
    # `failed` is a lifetime counter: one transient error that the retry absorbed would keep this alert
    # firing every run until the machine restarted. `failing` is the current run of failed POSTs, so the
    # alert tracks the sink's state now. A build that predates `failing` only has the lifetime count.
    failing = s["failing"] if "failing" in s else s.get("failed")
    if failing:
        out.append(f"logsink has failed its last {failing} POST(s) on {healthz_url}, last error "
                   f"{s.get('last_error') or '?'} — an HTTP 401 here means the INGEST token is dead.")
    return out


def _read_sink_state(path: str | None) -> list[str]:
    """The sink problems the last run reported, or none when there is no file yet or no path was given."""
    if not path or not Path(path).is_file():
        return []
    try:
        return [m for m in json.loads(Path(path).read_text()) if isinstance(m, str)]
    except (ValueError, TypeError):
        return []


def post_slack(webhook: str, text: str, dry: bool) -> None:
    if dry:
        print(f"[dry-run] would post: {text}")
        return
    if not webhook:
        raise RuntimeError("SLACK_ALERT_WEBHOOK unset — alert triggered but undeliverable")
    # The Workflow trigger expects exactly this variable and rejects extra keys. Do not enrich it.
    req = urllib.request.Request(webhook, data=json.dumps({"text": text}).encode(), method="POST")
    req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            if r.status >= 400:
                raise RuntimeError(f"Slack webhook HTTP {r.status}")
    except urllib.error.HTTPError as e:
        # A silently-rejected alert is the exact failure this whole script exists to avoid.
        raise RuntimeError(f"Slack webhook HTTP {e.code}: {e.read().decode(errors='replace')[:200]}") from None


def deliver(webhook: str, text: str, dry: bool) -> bool:
    """Post one alert, reporting a failed post instead of raising: a webhook that rejects one alert must not
    stop the checks after it from being read and posted. The run still ends red through the failure count."""
    try:
        post_slack(webhook, text, dry)
        return True
    except Exception as e:                                              # noqa: BLE001
        print(f"::error::alert not delivered: {e}", file=sys.stderr)
        return False


def main() -> int:
    a = _args()
    token = os.environ.get("AXIOM_QUERY_TOKEN", "").strip()
    dataset = os.environ.get("AXIOM_DATASET", "agent-service").strip()
    webhook = os.environ.get("SLACK_ALERT_WEBHOOK", "").strip()
    healthz = os.environ.get("AGENT_HEALTHZ_URL", "").strip()

    if not token:
        print("AXIOM_QUERY_TOKEN unset — cannot query. Inert without it, by design.", file=sys.stderr)
        return 2

    unknown = set(a.force) - {c["key"] for c in checks(dataset, a.window)}
    if unknown:
        print(f"--force names no check: {', '.join(sorted(unknown))}", file=sys.stderr)
        return 2

    alerts = failures = 0

    # Read volume BEFORE the checks, so every line below can say whether it tested anything. A failed
    # volume query must not read as "0 calls" — that would print NO DATA over checks that may well have
    # had data — so it is tracked as unknown and counted as a failure like any other broken query.
    try:
        calls = run_query(token, f"['{dataset}'] {VOLUME_APL}", a.window)
    except Exception as e:                                              # noqa: BLE001
        calls = None
        failures += 1
        print(f"::error::volume failed: {e}", file=sys.stderr)

    if calls == 0:
        note = "  [NO DATA — 0 sandbox calls in this window, so this is untested, not clean]"
    elif calls is None:
        note = "  [coverage unknown — the volume query failed]"
    else:
        note = ""

    for c in checks(dataset, a.window):
        w = c.get("window", a.window)
        try:
            n = run_query(token, c["apl"], w)
        except Exception as e:                                          # noqa: BLE001
            # One broken check must not hide the others — and must not pass silently either. A query
            # that errors every run is an alert that never fires, which is the worst of both.
            failures += 1
            print(f"::error::{c['key']} failed: {e}", file=sys.stderr)
            continue
        tripped = n < c["threshold"] if c["mode"] == "under" else n > c["threshold"]
        forced = c["key"] in a.force and not tripped
        tripped = tripped or forced
        rel = "<" if c["mode"] == "under" else ">"
        print(f"{c['key']}: {n} in {w} (alerts {rel}{c['threshold']}) "
              f"{'FORCED' if forced else 'ALERT' if tripped else 'ok'}{'' if tripped else note}")
        if tripped:
            alerts += 1
            test = "TEST, forced by hand, not a real reading. " if forced else ""
            failures += not deliver(webhook, f"🔴 agent-service — {test}{c['label']}: {n} in the last {w}. "
                                             f"{c['runbook']}", a.dry_run)

    # Volume, as a line in the log rather than a message in a channel. On a quiet window, widen to 24h
    # once — a quiet half hour and a quiet day are different facts about the same zero, and the second
    # query only runs when the first was empty, so it costs nothing on a busy day.
    if calls == 0:
        try:
            day = run_query(token, f"['{dataset}'] {VOLUME_APL}", "24h")
            print(f"volume: 0 sandbox calls in {a.window}, {day} in 24h — the checks above tested nothing in "
                  f"this window. Not an alert: see VOLUME_APL.")
        except Exception as e:                                          # noqa: BLE001
            failures += 1
            print(f"::error::volume(24h) failed: {e}", file=sys.stderr)
    elif calls is not None:
        print(f"volume: {calls} sandbox calls in {a.window}")

    # Say whether this check RAN, not only what it found. `sink_dropped` returns [] on a healthy sink
    # and the loop below prints nothing, so without this line an unset AGENT_HEALTHZ_URL, which skips
    # the check entirely, would be indistinguishable from a clean result in the run log: absence of a
    # complaint read as evidence of health, the failure this script exists to prevent.
    if not healthz:
        print("sink: SKIPPED — AGENT_HEALTHZ_URL unset, so nothing checked whether the sink is dropping "
              "records. Every count above is then a floor, not a total.")
    else:
        problems = sink_dropped(healthz)
        # The sink's counters only grow until the app restarts, so one failed POST reads the same on every
        # run after it. With --sink-state, a problem the last run already reported is not posted again; a
        # count that grows changes the message, and that posts. A dry run posts nothing, so it records nothing.
        seen = _read_sink_state(a.sink_state)
        fresh = [m for m in problems if m not in seen]
        held = len(problems) - len(fresh)
        print((f"sink: {len(problems)} problem(s) at {healthz}" if problems else f"sink: ok ({healthz})")
              + (f", {held} already posted by an earlier run" if held else ""))
        posted = [m for m in problems if m in seen]
        for msg in fresh:
            alerts += 1
            if deliver(webhook, f"🔴 agent-service — log sink: {msg}", a.dry_run):
                posted.append(msg)
            else:
                failures += 1
        # Only what reached the channel counts as posted: a post the webhook refused is tried again next run.
        if a.sink_state and not a.dry_run:
            Path(a.sink_state).write_text(json.dumps(posted))

    print(f"done — {alerts} alert(s), {failures} failure(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
