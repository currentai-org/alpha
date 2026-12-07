"""The E2B host's load reading and the alerts that read it."""

import importlib.util
import json
from pathlib import Path

import app

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "axiom_alert.py"


def _alert_module():
    spec = importlib.util.spec_from_file_location("axiom_alert_under_test", _SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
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


def test_a_host_at_four_fifths_of_its_capacity_for_several_readings_posts_the_near_full_alert(monkeypatch, capsys):
    out = _run_alert(monkeypatch, capsys, {"sandbox.pool": 5})
    assert "sandbox-host-near-full: 5" in out and "ALERT" in out
    assert "[dry-run] would post: 🔴 agent-service — E2B sandbox host readings at 80% or more of its capacity: 5" in out


def test_a_single_passing_reading_at_four_fifths_does_not_post_the_near_full_alert(monkeypatch, capsys):
    out = _run_alert(monkeypatch, capsys, {"sandbox.pool": 1})
    assert "sandbox-host-near-full: 1 in" in out and "ok" in out.split("sandbox-host-near-full:")[1].splitlines()[0]
    assert "would post" not in out


def test_refused_creates_post_the_host_refusing_alert_without_any_capacity_setting(monkeypatch, capsys):
    out = _run_alert(monkeypatch, capsys, {"sandbox.host_busy": 7})
    assert "code sandboxes refused because the E2B host is full: 7" in out


def test_a_quiet_dataset_posts_neither_sandbox_alert(monkeypatch, capsys):
    out = _run_alert(monkeypatch, capsys, {})
    assert "would post" not in out


def test_the_pool_reading_logs_one_line_per_answering_host_with_the_capacity_the_alert_compares_against(monkeypatch):
    events: list = []
    monkeypatch.setattr(app, "_log_event", lambda event, **f: events.append((event, f)))
    monkeypatch.setattr(app, "E2B_SLOT_CAPACITY", 10)
    monkeypatch.setattr(app, "SANDBOX_BACKEND", type("B", (), {"pool_load": staticmethod(lambda: {1: 9, 2: 3})})())
    assert app._sandbox_pool_tick() == {1: 9, 2: 3}
    assert [(e, f["slot"], f["running"], f["capacity"]) for e, f in events] == [
        ("sandbox.pool", 1, 9, 10), ("sandbox.pool", 2, 3, 10)]


def test_a_host_that_cannot_be_read_logs_a_failure_not_a_reading_of_zero(monkeypatch):
    events: list = []
    monkeypatch.setattr(app, "_log_event", lambda event, **f: events.append((event, f)))

    def down():
        raise ConnectionError("link down")

    monkeypatch.setattr(app, "SANDBOX_BACKEND", type("B", (), {"pool_load": staticmethod(down)})())
    assert app._sandbox_pool_tick() == {}
    assert [e for e, _ in events] == ["sandbox.pool_failed"]


def test_the_bwrap_backend_has_no_hosts_to_read(monkeypatch):
    events: list = []
    monkeypatch.setattr(app, "_log_event", lambda event, **f: events.append((event, f)))
    assert app.SANDBOX_BACKEND.name == "bwrap" and app._sandbox_pool_tick() == {}
    assert events == []


def test_healthz_names_the_per_account_sandbox_cap():
    assert app.healthz()["sandbox_account_max_live"] == (app.E2B_ACCOUNT_MAX_LIVE or "off")


def test_healthz_names_the_hosts_this_machine_has_auto_off_and_none_for_a_backend_without_hosts(monkeypatch):
    assert app.SANDBOX_BACKEND.name == "bwrap" and app.healthz()["sandbox_slots_auto_off"] == []
    backend = type("B", (), {"name": "e2b", "auto_off_slots": staticmethod(lambda: [2])})()
    monkeypatch.setattr(app, "SANDBOX_BACKEND", backend)
    assert app.healthz()["sandbox_slots_auto_off"] == [2]


def test_the_thread_pool_holds_more_calls_in_flight_than_anyios_default_forty():
    """Sandbox MCP calls and sync endpoints block a worker thread on the E2B host each; at anyio's default of 40 the
    41st call would wait for a thread while the host had room. The lifespan raises the limit to THREADPOOL_TOKENS."""
    import asyncio

    import anyio.to_thread

    async def widened() -> float:
        app._widen_thread_pool()
        return anyio.to_thread.current_default_thread_limiter().total_tokens

    assert app.THREADPOOL_TOKENS > 40
    assert asyncio.run(widened()) == app.THREADPOOL_TOKENS


def test_healthz_names_the_run_code_pause_window_chat_must_match():
    assert app.healthz()["sandbox_run_code_idle_s"] == app.E2B_RUN_CODE_IDLE_SECS


def test_a_forced_near_full_alert_posts_marked_as_a_test_on_a_quiet_reading(monkeypatch, capsys):
    mod = _alert_module()
    monkeypatch.setattr(mod, "run_query", lambda _token, _apl, _window: 0)
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.delenv("AGENT_HEALTHZ_URL", raising=False)
    monkeypatch.setattr("sys.argv", ["axiom_alert.py", "--dry-run", "--force", "sandbox-host-near-full"])
    mod.main()
    out = capsys.readouterr().out
    assert "sandbox-host-near-full: 0 in 30m (alerts >3) FORCED" in out
    assert "would post: 🔴 agent-service — TEST, forced by hand, not a real reading. E2B sandbox host readings" in out
    assert out.count("would post") == 1


def test_forcing_a_check_that_does_not_exist_exits_2_before_any_query(monkeypatch, capsys):
    mod = _alert_module()
    monkeypatch.setattr(mod, "run_query", lambda *_: (_ for _ in ()).throw(AssertionError("queried")))
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.setattr("sys.argv", ["axiom_alert.py", "--dry-run", "--force", "sandbox-host-nearly-full"])
    assert mod.main() == 2
    assert "--force names no check: sandbox-host-nearly-full" in capsys.readouterr().err


def test_a_rejected_post_still_reads_and_posts_the_checks_after_it_and_ends_red(monkeypatch, capsys):
    mod = _alert_module()
    posted: list = []

    def post(_webhook, text, _dry):
        posted.append(text)
        if len(posted) == 1:
            raise RuntimeError("Slack webhook HTTP 500: down")

    monkeypatch.setattr(mod, "run_query", lambda _token, apl, _window: 9 if "'sandbox." in apl else 0)
    monkeypatch.setattr(mod, "post_slack", post)
    monkeypatch.setenv("AXIOM_QUERY_TOKEN", "t")
    monkeypatch.delenv("AGENT_HEALTHZ_URL", raising=False)
    monkeypatch.setattr("sys.argv", ["axiom_alert.py"])
    assert mod.main() == 1
    assert [t.split(":")[0] for t in posted] == [
        "🔴 agent-service — E2B sandbox host readings at 80% or more of its capacity",
        "🔴 agent-service — code sandboxes refused because the E2B host is full"]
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
    for line in [ln for ln in out.splitlines() if ln.startswith("sandbox-host-")]:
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
    mod = _alert_module()
    api = "\n".join(p.read_text() for p in (Path(__file__).resolve().parent).glob("*.py") if not p.name.startswith("test_"))
    apls = [c["apl"] for c in mod.checks("agent-service", "30m")] + [mod.VOLUME_APL]
    for apl in apls:
        event = re.search(r"event == '([^']+)'", apl).group(1)
        assert f'"{event}"' in api, f"{event} is queried but nothing in api/ logs it"
