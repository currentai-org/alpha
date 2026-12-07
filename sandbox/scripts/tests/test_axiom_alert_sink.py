"""The log-sink alert follows the sink's current state, not its lifetime failure count."""
import io
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axiom_alert  # noqa: E402


def _healthz(monkeypatch, sink_stats):
    body = json.dumps({"logsink": sink_stats}).encode()
    monkeypatch.setattr(axiom_alert.urllib.request, "urlopen", lambda *a, **kw: io.BytesIO(body))


BASE = {"enabled": True, "dropped": 0, "last_error": "ConnectError"}


def test_one_failed_post_the_retry_absorbed_does_not_alert(monkeypatch):
    _healthz(monkeypatch, {**BASE, "failed": 1, "failing": 0})
    assert axiom_alert.sink_dropped("https://x/healthz") == []


def test_posts_still_failing_alert_with_the_last_error(monkeypatch):
    _healthz(monkeypatch, {**BASE, "failed": 4, "failing": 3})
    out = axiom_alert.sink_dropped("https://x/healthz")
    assert len(out) == 1 and "last 3 POST" in out[0] and "ConnectError" in out[0]


def test_a_build_without_failing_falls_back_to_the_lifetime_count(monkeypatch):
    _healthz(monkeypatch, {**BASE, "failed": 2})
    assert len(axiom_alert.sink_dropped("https://x/healthz")) == 1
