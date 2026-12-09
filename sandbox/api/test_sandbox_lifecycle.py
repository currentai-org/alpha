"""Deleting a conversation or an account deletes its sandboxes, and idle ones are reaped."""

import app
import pytest
import store as store_mod


class RecordingBackend:
    name = "docker"

    def __init__(self, fail=False):
        self.destroyed, self.swept, self.fail = [], [], fail

    def destroy(self, principal, conversation):
        if self.fail:
            raise ConnectionError("sandbox host down")
        self.destroyed.append((principal, conversation))
        return 1

    def sweep(self, older_than_secs):
        if self.fail:
            raise ConnectionError("sandbox host down")
        self.swept.append(older_than_secs)
        return ["k"]


@pytest.fixture
def backend(monkeypatch):
    b = RecordingBackend()
    monkeypatch.setattr(app, "SANDBOX_BACKEND", b)
    monkeypatch.setattr(app, "store", store_mod.Store(":memory:"))
    return b


def test_deleting_conversations_removes_their_workdirs_and_sandboxes_for_that_visitor_only(backend, tmp_path):
    keep, gone = tmp_path / "keep", tmp_path / "gone"
    for d in (keep, gone):
        d.mkdir()
    app.store.touch_session_workdir("svc/alice", "conv-1", str(gone))
    app.store.touch_session_workdir("svc/alice", "conv-2", str(keep))
    app.store.touch_session_workdir("svc/bob", "conv-1", str(keep))     # same id, another visitor

    r = app.delete_sessions(app.DeleteSessionsRequest(subject="alice", session_ids=["conv-1"]), "svc")

    assert (r.workdirs_deleted, r.sandboxes_deleted) == (1, 1)
    assert backend.destroyed == [("svc/alice", "conv-1")]
    assert not gone.exists() and keep.exists()
    assert app.store.get_session_workdir("svc/alice", "conv-2") == str(keep)
    assert app.store.get_session_workdir("svc/bob", "conv-1") == str(keep)


def test_a_conversation_with_no_workdir_here_still_has_its_sandbox_killed(backend):
    r = app.delete_sessions(app.DeleteSessionsRequest(subject="alice", session_ids=["conv-9"]), "svc")
    assert (r.workdirs_deleted, r.sandboxes_deleted) == (0, 1)
    assert ("svc/alice", "conv-9") in backend.destroyed


def test_deleting_an_account_kills_every_conversations_sandboxes(backend, tmp_path):
    for sid in ("a", "b"):
        (tmp_path / sid).mkdir()
        app.store.touch_session_workdir("svc/alice", sid, str(tmp_path / sid))
    app.delete_caller(app.DeleteCallerRequest(subject="alice"), "svc")
    assert sorted(backend.destroyed) == [("svc/alice", "a"), ("svc/alice", "b")]


def test_the_reaper_sweeps_sandboxes_at_the_session_idle_limit(backend):
    assert app._sweep_sandboxes() == ["k"]
    assert backend.swept == [app.SESSION_IDLE_SECS]


def test_an_unreachable_sandbox_host_never_fails_a_delete_or_a_reaper_pass(monkeypatch, tmp_path):
    monkeypatch.setattr(app, "SANDBOX_BACKEND", RecordingBackend(fail=True))
    monkeypatch.setattr(app, "store", store_mod.Store(":memory:"))
    (tmp_path / "w").mkdir()
    app.store.touch_session_workdir("svc/alice", "conv-1", str(tmp_path / "w"))
    r = app.delete_sessions(app.DeleteSessionsRequest(subject="alice", session_ids=["conv-1"]), "svc")
    assert (r.workdirs_deleted, r.sandboxes_deleted) == (1, 0)
    assert app._sweep_sandboxes() == []
