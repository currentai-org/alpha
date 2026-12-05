"""The sandbox service's store (SQLite, optionally a shared Postgres for the task rows).

Two things live here:

- `session_workdirs`: which host directory holds each (principal, conversation)'s workspace under the bwrap backend,
  and when it was last used. Always the local SQLite file, since a workdir path names this machine's disk.
- `tasks`, `task_events` and `verify_corpus`: rows an earlier version of this service wrote. Nothing writes them any
  more. They stay until their retention runs out (`prune`, `prune_corpus`), and account deletion and account merge
  (`delete_for_user`, `migrate_caller`) still reach them, so a person's old rows go with their account. With
  `tasks_url` set (AGENT_TASKS_DATABASE_URL) the task rows live in that Postgres.
"""
from __future__ import annotations

import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import LiteralString, cast

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
    id              TEXT PRIMARY KEY,
    "user"          TEXT NOT NULL,
    state           TEXT NOT NULL,
    result          TEXT,
    result_truncated INTEGER NOT NULL DEFAULT 0,
    error           TEXT,
    summary         TEXT,
    verified        INTEGER NOT NULL DEFAULT 0,
    model_calls     INTEGER NOT NULL DEFAULT 0,
    tokens          INTEGER NOT NULL DEFAULT 0,
    created_at      REAL NOT NULL,
    updated_at      REAL NOT NULL,
    artifacts       TEXT,
    -- The deadline the CALLER stated, in seconds, or NULL when it said nothing. Deliberately not the
    -- EFFECTIVE wall clock: the effective value equals the server ceiling whenever the caller is silent,
    -- so counting "below the ceiling" would silently re-interpret every historical row the day
    -- AGENT_WALL_CLOCK_SECS moves. NULL-vs-set answers "did a caller ask" for all time, and the value
    -- itself gives the distribution of what they asked for.
    caller_wall_clock INTEGER,
    -- the client's honesty-caveat verdict for this task (endpointAgent.ts's serviceFlagged
    -- gates on this being non-blank). Was in-memory only — a task reconstructed from this store after
    -- eviction or a restart got its real `result` back but never its caveat, which is the false-confidence
    -- outcome this field exists to prevent. NULL/absent reads as "" in Python, same as never-set.
    unrun_detail    TEXT,
    session_expired INTEGER,
    -- the machine running the task, the time its lease runs out, and a cancel asked for on
    -- another machine. Only a shared store reads them; on one machine they stay NULL and 0.
    owner           TEXT,
    lease_until     REAL,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    -- the executor model the task ran on; NULL on a row from before, which ran on AGENT_MODEL.
    model           TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_user_created ON tasks("user", created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);

-- each task's event stream, so a machine other than the owner can replay it. Written only when
-- the store is shared; one machine streams from its in-memory buffer.
CREATE TABLE IF NOT EXISTS task_events (
    task_id   TEXT NOT NULL,
    seq       INTEGER NOT NULL,
    type      TEXT NOT NULL,
    data      TEXT NOT NULL,
    PRIMARY KEY (task_id, seq)
);
"""

_LOCAL_SCHEMA = """
-- maps a (user, session_id) pair to the workdir it persists across turns. Separate table, not a
-- tasks column — a session outlives any single task row and isn't keyed by task id at all.
CREATE TABLE IF NOT EXISTS session_workdirs (
    user          TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    workdir       TEXT NOT NULL,
    created_at    REAL NOT NULL,
    last_used_at  REAL NOT NULL,
    PRIMARY KEY (user, session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_workdirs_last_used ON session_workdirs(last_used_at);

-- every Tier 1 (deterministic expect_sorted_by/expect_columns rejection) and Tier 2
-- (best-of-N value disagreement) catch, durably — the labeled corpus a later LLM critic needs before it can start
-- building an LLM critic. Fire-and-discard through attempt_rejections/unrun_detail alone (both in-memory,
-- both dead with the process) would leave nothing for a critic to train against.
CREATE TABLE IF NOT EXISTS verify_corpus (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT NOT NULL,
    created_at  REAL NOT NULL,
    tier        TEXT NOT NULL,   -- "tier1" | "tier2"
    kind        TEXT NOT NULL,   -- "expect_sorted_by" | "expect_columns" | "value_disagreement"
    prompt      TEXT NOT NULL,
    code        TEXT,            -- best-effort snapshot of what the agent wrote this attempt
    output      TEXT,            -- the attempt's answer text
    detail      TEXT NOT NULL    -- the verify/disagreement reason
);
CREATE INDEX IF NOT EXISTS idx_verify_corpus_created ON verify_corpus(created_at);
"""

# `CREATE TABLE IF NOT EXISTS` is a no-op against a database that already has the table, so a column added
# to _SCHEMA reaches a fresh database and never an existing one. Every
# column added after a database first exists needs a line here too. Idempotent: applied only when absent.
_ADD_COLUMNS = (("artifacts", "TEXT"), ("caller_wall_clock", "INTEGER"), ("session_expired", "INTEGER"),
                ("unrun_detail", "TEXT"), ("owner", "TEXT"), ("lease_until", "REAL"),
                ("cancel_requested", "INTEGER NOT NULL DEFAULT 0"), ("model", "TEXT"))

class _Tasks:
    """Where task rows, their events and cancel requests live: this machine's SQLite connection, or a shared
    Postgres. The queries are written once, for SQLite, with `"user"` quoted (a reserved word in Postgres)
    and `?` placeholders, which the Postgres side rewrites to `%s`; nothing else in them differs."""

    shared = False

    def run(self, sql: str, params: tuple = (), fetch: str | None = None):  # pragma: no cover — interface
        raise NotImplementedError

    def many(self, sql: str, rows: list[tuple]) -> None:  # pragma: no cover — interface
        raise NotImplementedError


class _SqliteTasks(_Tasks):
    def __init__(self, db: sqlite3.Connection, lock: threading.Lock):
        self._db, self._lock = db, lock

    def run(self, sql, params=(), fetch=None):
        with self._lock:
            cur = self._db.execute(sql, params)
            one = cur.fetchone() if fetch == "one" else None
            rows = cur.fetchall() if fetch == "all" else []
            self._db.commit()
        if fetch == "one":
            return dict(one) if one is not None else None
        if fetch == "all":
            return [dict(r) for r in rows]
        return cur.rowcount

    def many(self, sql, rows):
        with self._lock:
            self._db.executemany(sql, rows)
            self._db.commit()


class _PgTasks(_Tasks):
    """the sandbox service's own Postgres. A small pool, because the run threads and the request
    threads write at once; `check` replaces a connection Neon closed while it sat idle."""

    shared = True

    def __init__(self, url: str):
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool

        self._pool = ConnectionPool(url, min_size=1, max_size=int(os.environ.get("AGENT_TASKS_POOL_MAX", "8")),
                                    kwargs={"autocommit": True, "row_factory": dict_row},
                                    check=ConnectionPool.check_connection, open=True)
        with self._pool.connection() as c:
            c.execute(cast(LiteralString, self._types(_SCHEMA)))
            for col, decl in _ADD_COLUMNS:
                c.execute(cast(LiteralString, f"ALTER TABLE tasks ADD COLUMN IF NOT EXISTS {col} {self._types(decl)}"))
            c.execute("CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner) WHERE owner IS NOT NULL")

    @staticmethod
    def _types(ddl: str) -> str:
        # Postgres REAL is 4 bytes, which rounds an epoch timestamp by up to a couple of minutes; SQLite's
        # REAL is 8. Every timestamp column would compare wrong without this.
        return ddl.replace(" REAL", " DOUBLE PRECISION")

    @staticmethod
    def _pg(sql: str) -> LiteralString:
        # Every query reaching here is a literal in this file.
        return cast(LiteralString, sql.replace("?", "%s"))

    def run(self, sql, params=(), fetch=None):
        with self._pool.connection() as c:
            cur = c.execute(self._pg(sql), params)
            if fetch == "one":
                return cur.fetchone()
            if fetch == "all":
                return cur.fetchall()
            return cur.rowcount

    def many(self, sql, rows):
        with self._pool.connection() as c, c.cursor() as cur:
            cur.executemany(self._pg(sql + " ON CONFLICT DO NOTHING"), rows)

    def close(self) -> None:
        self._pool.close()


class Store:
    def __init__(self, path: str, tasks_url: str | None = None):
        self.path = path
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        # check_same_thread=False + our own lock: the worker threads and the request threads share one conn.
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        # WAL + NORMAL: an OS crash / power loss can lose the LAST committed txn (an app crash cannot).
        # Set AGENT_DB_SYNC=FULL for fsync-every-commit durability at a write-latency cost.
        sync = os.environ.get("AGENT_DB_SYNC", "NORMAL").upper()
        if sync not in ("OFF", "NORMAL", "FULL", "EXTRA"):
            sync = "NORMAL"
        with self._lock:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute(f"PRAGMA synchronous={sync}")
            self._db.executescript(_SCHEMA + _LOCAL_SCHEMA)
            have = {r["name"] for r in self._db.execute("PRAGMA table_info(tasks)")}
            for col, decl in _ADD_COLUMNS:
                if col not in have:
                    self._db.execute(f"ALTER TABLE tasks ADD COLUMN {col} {decl}")
            self._db.commit()
        self._tasks: _Tasks = _PgTasks(tasks_url) if tasks_url else _SqliteTasks(self._db, self._lock)
        if tasks_url:
            self.imported = self._import_local_tasks()

    def _import_local_tasks(self) -> int:
        """Move this machine's SQLite task rows into the shared store, keeping any already there. The spend
        ledger, caller history and old results live in those rows, so the switch to a shared store must not
        start them from zero. A move, not a copy: once the shared store holds a row, its prune and
        delete_for_user are the only ones that reach it, and a local copy left behind would come back on
        the next boot after either had removed it. The local rows go only after the insert succeeds."""
        with self._lock:
            rows = [dict(r) for r in self._db.execute("SELECT * FROM tasks")]
        if not rows:
            return 0
        cols = list(rows[0])
        quoted = ",".join(f'"{c}"' for c in cols)
        marks = ",".join("?" * len(cols))
        self._tasks.many(f"INSERT INTO tasks ({quoted}) VALUES ({marks})",  # noqa: S608 — local column names
                         [tuple(r[c] for c in cols) for r in rows])
        with self._lock:
            self._db.executemany("DELETE FROM tasks WHERE id=?", [(r["id"],) for r in rows])
            self._db.commit()
        return len(rows)

    @property
    def shared(self) -> bool:
        """True when other machines read and write the same task rows."""
        return self._tasks.shared

    def prune(self, older_than_secs: float) -> int:
        """Delete task rows whose last update is older than the cutoff, and their events. Returns # deleted. Every
        row is old history now, so its state does not matter: one a crash left mid-run goes the same way."""
        cutoff = time.time() - older_than_secs
        self._tasks.run("DELETE FROM task_events WHERE task_id IN (SELECT id FROM tasks WHERE updated_at < ?)",
                        (cutoff,))
        return self._tasks.run("DELETE FROM tasks WHERE updated_at < ?", (cutoff,))

    def get_session_workdir(self, user: str, session_id: str) -> str | None:
        with self._lock:
            row = self._db.execute(
                "SELECT workdir FROM session_workdirs WHERE user=? AND session_id=?", (user, session_id),
            ).fetchone()
        return row["workdir"] if row else None

    def get_session_workdir_info(self, user: str, session_id: str) -> tuple[str, float] | None:
        """(workdir, last_used_at) for an artifact fetch, which needs last_used_at to state a real expiry."""
        with self._lock:
            row = self._db.execute(
                "SELECT workdir, last_used_at FROM session_workdirs WHERE user=? AND session_id=?",
                (user, session_id),
            ).fetchone()
        return (row["workdir"], row["last_used_at"]) if row else None

    def touch_session_workdir(self, user: str, session_id: str, workdir: str) -> None:
        """Creates the row on first call; on a repeat call, sets workdir to whatever is passed AND bumps
        last_used_at. The caller (api/app.py's _sandbox_workdir) always passes the workdir it actually uses
        — the SAME value on an ordinary reuse (so this is a no-op on workdir), or a NEW one when the prior
        directory was gone and a fresh one had to be made (the expired-session case). Both must land: an
        `ON CONFLICT` that updated only last_used_at would leave an expired session's row pointing at a
        directory that no longer exists, forever."""
        now = time.time()
        with self._lock:
            self._db.execute(
                "INSERT INTO session_workdirs (user, session_id, workdir, created_at, last_used_at) "
                "VALUES (?,?,?,?,?) "
                "ON CONFLICT(user, session_id) DO UPDATE SET "
                "workdir=excluded.workdir, last_used_at=excluded.last_used_at",
                (user, session_id, workdir, now, now),
            )
            self._db.commit()

    def prune_idle_sessions(self, older_than_secs: float) -> list[tuple[str, str, str]]:
        """Deletes session_workdirs rows idle past the cutoff, returning (user, session_id, workdir) for
        each — the actual rmtree happens in api/app.py, this module does no filesystem I/O."""
        cutoff = time.time() - older_than_secs
        with self._lock:
            rows = self._db.execute(
                "SELECT user, session_id, workdir FROM session_workdirs WHERE last_used_at < ?", (cutoff,),
            ).fetchall()
            self._db.execute("DELETE FROM session_workdirs WHERE last_used_at < ?", (cutoff,))
            self._db.commit()
        return [(r["user"], r["session_id"], r["workdir"]) for r in rows]

    def session_workdir_paths(self) -> set[str]:
        """Every currently-known session workdir path — so the boot-time stale-scratch sweep (which shares
        the same directory prefix/root) can skip them and leave their lifecycle to the idle reaper alone."""
        with self._lock:
            rows = self._db.execute("SELECT workdir FROM session_workdirs").fetchall()
        return {r["workdir"] for r in rows}

    def migrate_caller(self, caller: str, old_subject: str, new_subject: str) -> dict:
        """Re-key one caller's task rows from an old X-Agent-Subject onto a new one: the anonymous session a
        visitor used and the account they then sign into are different subjects, and the rows follow the account,
        so deleting the account later reaches them. A straight re-key, not a merge: a returning signed-in user's
        own prior rows are untouched. Idempotent — once migrated, no row
        matches `old_subject` any more, so a repeat call (a retried request, a double sign-in event)
        touches zero rows, mirroring migrateAnonymousConversations' contract on the chat side.
        Scoped to `caller` (the endpoint's own authenticated identity), never a value the request body
        supplies, so one caller cannot re-key another's rows.
        NOTE: does not touch `session_workdirs` — a live mid-conversation session's workdir mapping is
        keyed on the OLD principal and is not migrated here. Re-keying those rows blindly could collide on
        the (user, session_id) primary key with a row the new principal already owns."""
        if not old_subject or not new_subject or old_subject == new_subject:
            return {"migrated": 0}
        old_principal = f"{caller}/{old_subject}"
        new_principal = f"{caller}/{new_subject}"
        n = self._tasks.run('UPDATE tasks SET "user"=? WHERE "user"=?', (new_principal, old_principal))
        return {"migrated": n}

    def delete_for_user(self, caller: str, subject: str) -> dict:
        """Delete every task row and session_workdirs row for ONE (caller, subject) principal — the
        account-deletion counterpart to migrate_caller's re-key. Exact-principal match, not a caller-wide
        prefix match: this deletes one person's history, not every subject a caller has ever asserted.

        Returns the deleted session_workdirs paths too — this method does no filesystem I/O, the
        same contract prune_idle_sessions already uses; the caller rmtrees them.

        Does NOT touch verify_corpus: those rows are keyed by task_id, not by user, and are a
        separate dataset with its own age-based retention (`prune_corpus`). A per-user delete does not reach it."""
        principal = f"{caller}/{subject}" if subject else caller
        with self._lock:
            workdir_rows = self._db.execute(
                "SELECT session_id, workdir FROM session_workdirs WHERE user=?", (principal,)
            ).fetchall()
            self._db.execute("DELETE FROM session_workdirs WHERE user=?", (principal,))
            self._db.commit()
        self._tasks.run('DELETE FROM task_events WHERE task_id IN (SELECT id FROM tasks WHERE "user"=?)', (principal,))
        n = self._tasks.run('DELETE FROM tasks WHERE "user"=?', (principal,))
        return {
            "tasks_deleted": n,
            "workdirs": [(r["session_id"], r["workdir"]) for r in workdir_rows],
        }

    def delete_sessions(self, principal: str, session_ids: list[str]) -> list[str]:
        """Delete the named sessions' workdir rows for ONE principal and return their paths, for a deleted
        conversation. The task rows stay: they are the account's history, which `delete_for_user`
        removes with the account. No filesystem I/O, as `prune_idle_sessions`; the caller rmtrees."""
        if not session_ids:
            return []
        marks = ",".join("?" * len(session_ids))
        with self._lock:
            rows = self._db.execute(
                f"SELECT workdir FROM session_workdirs WHERE user=? AND session_id IN ({marks})",  # noqa: S608
                (principal, *session_ids)).fetchall()
            self._db.execute(f"DELETE FROM session_workdirs WHERE user=? AND session_id IN ({marks})",  # noqa: S608
                             (principal, *session_ids))
            self._db.commit()
        return [r["workdir"] for r in rows]

    def count(self) -> int:
        return int(self._tasks.run("SELECT COUNT(*) AS c FROM tasks", fetch="one")["c"])

    def prune_corpus(self, older_than_secs: float) -> int:
        """Delete verify_corpus rows older than the cutoff. Unlike `prune` (terminal tasks only —
        RUNNING/WORKING rows are never touched), every row here is already a completed observation the
        moment it's written, so age alone decides. Tier 1 (expect_sorted_by/expect_columns rejections)
        logs on every real caller, independent of AGENT_VALUE_CONSISTENCY_CHECK — this table grows
        whether or not that flag is raised, so it has its own retention rather than inheriting Tier 2's
        flag-gated behaviour. Returns # deleted."""
        cutoff = time.time() - older_than_secs
        with self._lock:
            cur = self._db.execute("DELETE FROM verify_corpus WHERE created_at < ?", (cutoff,))
            self._db.commit()
            return cur.rowcount

    def close(self) -> None:
        with self._lock:
            self._db.close()
        if isinstance(self._tasks, _PgTasks):
            self._tasks.close()
