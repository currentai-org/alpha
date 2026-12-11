"""scripts/axiom_alert.py: its run loop, sink check and state file, against stand-in checks."""

import importlib.util
import json
from pathlib import Path

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "axiom_alert.py"

# The script defines no event-count checks of its own now, so the loop is exercised with these two.
_FAKE_CHECKS = [
    {"key": "fake-one", "label": "first fake check", "mode": "over", "threshold": 3, "runbook": "r1",
     "apl": "['agent-service'] | where event == 'fake.one' | summarize count()"},
    {"key": "fake-two", "label": "second fake check", "mode": "over", "threshold": 3, "runbook": "r2",
     "apl": "['agent-service'] | where event == 'fake.two' | summarize count()"},
]


def _alert_module(fake=True):
    spec = importlib.util.spec_from_file_location("axiom_alert_under_test", _SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    if fake:
        mod.checks = lambda _dataset, _window: _FAKE_CHECKS
    return mod


def _run_alert(monkeypatch, capsys, counts):
    """`main()` in dry-run with each check's query answered from `counts`, keyed by the event the query reads."""
    mod = _alert_module()

    def fake_query(_token, apl, _window):
        for event, n in counts.items():
            if f"'{event}'" in apl:
                return n
        return 0

    monkeypatch.setattr(mod, "run_query", fake_query)
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.delenv("AGENT_HEALTHZ_URL", raising=False)
    monkeypatch.setattr("sys.argv", ["axiom_alert.py", "--dry-run"])
    mod.main()
    return capsys.readouterr().out


def test_forcing_a_check_that_does_not_exist_exits_2_before_any_query(monkeypatch, capsys):
    mod = _alert_module()
    monkeypatch.setattr(mod, "run_query", lambda *_: (_ for _ in ()).throw(AssertionError("queried")))
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.setattr("sys.argv", ["axiom_alert.py", "--dry-run", "--force", "fake-nonexistent"])
    assert mod.main() == 2
    assert "--force names no check: fake-nonexistent" in capsys.readouterr().err




def test_a_rejected_post_still_reads_and_posts_the_checks_after_it_and_ends_red(monkeypatch, capsys):
    mod = _alert_module()
    posted: list = []

    def post(_webhook, text, _dry):
        posted.append(text)
        if len(posted) == 1:
            raise RuntimeError("Slack webhook HTTP 500: down")

    monkeypatch.setattr(mod, "run_query", lambda _token, apl, _window: 9 if "'fake." in apl else 0)
    monkeypatch.setattr(mod, "post_slack", post)
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.delenv("AGENT_HEALTHZ_URL", raising=False)
    monkeypatch.setattr("sys.argv", ["axiom_alert.py"])
    assert mod.main() == 1
    assert [t.split(":")[0] for t in posted] == ["🔴 agent-service — first fake check",
                                                 "🔴 agent-service — second fake check"]
    assert "alert not delivered: Slack webhook HTTP 500" in capsys.readouterr().err


def _run_sink(monkeypatch, capsys, tmp_path, logsink, *extra, refuse=False):
    """`main()` with a quiet dataset and /healthz reporting `logsink`; returns what it posted and printed.
    With `refuse`, the webhook rejects every post."""
    mod = _alert_module()
    posted: list = []

    def post(_w, text, _d):
        if refuse:
            raise RuntimeError("Slack webhook HTTP 500: down")
        posted.append(text)

    monkeypatch.setattr(mod, "run_query", lambda *_: 0)
    monkeypatch.setattr(mod, "post_slack", post)

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return json.dumps({"build": "b1", "logsink": logsink}).encode()

    monkeypatch.setattr(mod.urllib.request, "urlopen", lambda *_a, **_k: _Resp())
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.setenv("SLACK_ALERT_WEBHOOK", "https://hooks.example.org/x")
    monkeypatch.setenv("AGENT_HEALTHZ_URL", "https://sandbox.example.org/healthz")
    monkeypatch.setattr("sys.argv", ["axiom_alert.py", "--sink-state", str(tmp_path / "sink.json"), *extra])
    mod.main()
    return posted, capsys.readouterr().out


_ONE_FAILED = {"enabled": True, "dropped": 0, "failed": 1, "last_error": "ConnectError"}


def test_a_failed_sink_post_the_last_run_already_reported_is_not_posted_again(monkeypatch, capsys, tmp_path):
    first, _ = _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    second, out = _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    assert len(first) == 1 and "1 failed POST(s)" in first[0]
    assert second == []
    assert "sink: 1 problem(s) at https://sandbox.example.org/healthz, 1 already posted by an earlier run" in out


def test_a_sink_failure_count_that_grows_posts_again(monkeypatch, capsys, tmp_path):
    _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    posted, _ = _run_sink(monkeypatch, capsys, tmp_path, {**_ONE_FAILED, "failed": 2})
    assert len(posted) == 1 and "2 failed POST(s)" in posted[0]


def test_a_sink_problem_that_clears_and_comes_back_posts_again(monkeypatch, capsys, tmp_path):
    _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    cleared, out = _run_sink(monkeypatch, capsys, tmp_path, {**_ONE_FAILED, "failed": 0})
    back, _ = _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    assert cleared == [] and "sink: ok" in out
    assert len(back) == 1


def test_a_dry_run_records_nothing_so_the_next_real_run_still_posts(monkeypatch, capsys, tmp_path):
    _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED, "--dry-run")
    posted, _ = _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    assert len(posted) == 1



def test_a_sink_alert_the_webhook_refused_is_posted_again_on_the_next_run(monkeypatch, capsys, tmp_path):
    refused, _ = _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED, refuse=True)
    posted, _ = _run_sink(monkeypatch, capsys, tmp_path, _ONE_FAILED)
    assert refused == []
    assert len(posted) == 1 and "1 failed POST(s)" in posted[0]


def test_a_window_with_no_sandbox_calls_marks_every_check_untested_rather_than_clean(monkeypatch, capsys):
    out = _run_alert(monkeypatch, capsys, {"sandbox_mcp.call": 0})
    for line in [ln for ln in out.splitlines() if ln.startswith("fake-")]:
        assert "[NO DATA — 0 sandbox calls in this window, so this is untested, not clean]" in line
    assert "volume: 0 sandbox calls in 30m, 0 in 24h" in out


def test_a_window_with_sandbox_calls_prints_their_count_and_no_untested_mark(monkeypatch, capsys):
    out = _run_alert(monkeypatch, capsys, {"sandbox_mcp.call": 12})
    assert "volume: 12 sandbox calls in 30m" in out
    assert "NO DATA" not in out


def test_every_check_and_the_volume_count_read_an_event_the_service_still_emits():
    """A check on an event nothing writes reads ok forever: each event the script queries must be logged somewhere
    in api/, so retiring an event without retiring its check fails here."""
    import re
    mod = _alert_module(fake=False)
    api = "\n".join(p.read_text() for p in (Path(__file__).resolve().parent).glob("*.py") if not p.name.startswith("test_"))
    apls = [c["apl"] for c in mod.checks("agent-service", "30m")] + [mod.VOLUME_APL]
    for apl in apls:
        event = re.search(r"event == '([^']+)'", apl).group(1)
        assert f'"{event}"' in api, f"{event} is queried but nothing in api/ logs it"
