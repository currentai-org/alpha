"""The task rows an earlier version of this service wrote, on one machine (SQLite) and shared (Postgres).

Nothing writes these rows any more; they stay only so retention, sign-in migration and account deletion still
reach them. The Postgres half needs `AGENT_TEST_POSTGRES_URL`, a database these tests may empty; CI runs a
Postgres service for it. Without it those cases skip and the SQLite half still runs.
"""

import os
import time

import pytest
import store as store_mod

PG_URL = os.environ.get("AGENT_TEST_POSTGRES_URL")
needs_pg = pytest.mark.skipif(not PG_URL, reason="AGENT_TEST_POSTGRES_URL not set")


def _pg_store():
    import psycopg

    with psycopg.connect(PG_URL, autocommit=True) as c:
        c.execute("DROP TABLE IF EXISTS task_events")
        c.execute("DROP TABLE IF EXISTS tasks")
    return store_mod.Store(":memory:", tasks_url=PG_URL)


@pytest.fixture(params=["sqlite", pytest.param("postgres", marks=needs_pg)])
def store(request):
    s = store_mod.Store(":memory:") if request.param == "sqlite" else _pg_store()
    yield s
    s.close()


def _row(s, task_id, user, updated_at=None, events=0):
    now = time.time() if updated_at is None else updated_at
    s._tasks.run('INSERT INTO tasks (id,"user",state,created_at,updated_at) VALUES (?,?,?,?,?)',
                 (task_id, user, "WORKING", now, now))
    for seq in range(1, events + 1):
        s._tasks.run("INSERT INTO task_events (task_id,seq,type,data) VALUES (?,?,?,?)", (task_id, seq, "state", "{}"))


def _users(s):
    return sorted(r["user"] for r in s._tasks.run('SELECT "user" FROM tasks', fetch="all"))


def _events(s):
    return s._tasks.run("SELECT COUNT(*) AS c FROM task_events", fetch="one")["c"]


def test_rows_move_with_a_sign_in_and_go_with_an_account_deletion(store):
    _row(store, "a", "chat/anon", events=2)
    _row(store, "b", "chat/user-1")
    _row(store, "c", "other/anon")
    assert store.migrate_caller("chat", "anon", "user-1") == {"migrated": 1}
    assert _users(store) == ["chat/user-1", "chat/user-1", "other/anon"]
    assert store.delete_for_user("chat", "user-1")["tasks_deleted"] == 2
    assert (_users(store), _events(store)) == (["other/anon"], 0)


def test_prune_removes_old_rows_and_their_events_whatever_their_state(store):
    _row(store, "old", "u", updated_at=time.time() - 3600, events=3)
    _row(store, "new", "u", events=1)
    assert store.prune(60) == 1
    assert (store.count(), _events(store)) == (1, 1)


def test_one_machine_store_is_not_shared():
    s = store_mod.Store(":memory:")
    assert not s.shared
    s.close()


@needs_pg
def test_a_postgres_store_is_shared():
    s = _pg_store()
    assert s.shared
    s.close()
