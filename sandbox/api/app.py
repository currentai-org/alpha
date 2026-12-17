"""
Public AI sandbox service: a private place for each chat conversation to run code.

Chat calls one MCP server here (`/mcp`, `sandbox_mcp.py`) whose tools run Python and shell commands in a sandbox of
the conversation's own and read and write its files. The sandbox is an E2B microVM when hosted, a hardened Docker
container on a self-hosted stack, and a bubblewrap child of this process for local stacks and the tests
(`sandbox_backend.py`). Every sandbox has no network at all and a fixed environment, so neither the internet nor a
secret of this service is within reach of the code it runs.

Beside the MCP server:
  - GET  /sessions/{session_id}/artifacts/{filename}  one file back out of a conversation's workspace
  - POST /sessions/delete                             a deleted conversation's workspace and sandbox go too
  - POST /callers/delete, /callers/migrate            account deletion and account merge
  - GET  /healthz, /metrics

Auth is chat's: a bearer JWT signed with the shared WEBUI_SECRET_KEY, plus X-Agent-Subject naming the visitor
inside the caller and X-Agent-Account saying whether they are signed in.

Run:  python serve.py   (or `uvicorn app:app`)
"""
from __future__ import annotations

import hmac
import os
import posixpath
import re
import shutil
import stat
import tempfile
import threading
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

import home_machine
import logsink
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import PlainTextResponse, Response, StreamingResponse
from pydantic import BaseModel, Field
from sandbox_backend import BwrapBackend, SandboxError, Tier
from sandbox_mcp import build_sandbox_server, sandbox_http_app
from store import Store

# Fly sets this per machine; unset off Fly (local dev, tests). Used to route a conversation's calls to the machine
# holding its workdir (home_machine.py).
FLY_MACHINE_ID = os.environ.get("FLY_MACHINE_ID")
# Contract version for the chat↔service boundary. Bump on any breaking change so chat can detect drift via /healthz.
API_VERSION = 1
# The commit this image was built from (deploy/Dockerfile's GIT_SHA build arg). Reported as "unknown" when unset,
# never omitted: a missing key reads as "old service", an absent value as "nobody passed the build arg".
BUILD_SHA = os.environ.get("AGENT_BUILD_SHA", "").strip()

# ---- the bubblewrap profile (AGENT_SANDBOX_BACKEND=bwrap only) ----------------------------------------------
#   off    — no isolation at all; a dev box that only runs the tests
#   bwrap  — host read-only, home/tmp/data dirs hidden behind sized tmpfs, the workdir the only writable path,
#            no network (`BwrapBackend` adds --unshare-net), a seccomp filter and prlimit caps
#   custom — an operator-supplied wrapper command in AGENT_SANDBOX_ARGS
SANDBOX = os.environ.get("AGENT_SANDBOX", "off")
SANDBOX_ARGS = os.environ.get("AGENT_SANDBOX_ARGS", "")
SANDBOX_REQUIRED = os.environ.get("AGENT_SANDBOX_REQUIRED", "") == "1"   # fail-closed: refuse to run unsandboxed
RLIMIT_ENABLED = os.environ.get("AGENT_RLIMITS", "1") != "0"
RLIMIT_NPROC = int(os.environ.get("AGENT_RLIMIT_NPROC", "512"))          # tasks per UID, shared with the app
RLIMIT_FSIZE = int(os.environ.get("AGENT_RLIMIT_FSIZE", "268435456"))    # 256MB, per file
TMPFS_BYTES = int(os.environ.get("AGENT_TMPFS_BYTES", "67108864"))       # 64MB per masking mount
# The syscall filter bwrap loads, built into the image by deploy/seccomp/gen.c.
SECCOMP_PATH = os.environ.get("AGENT_SECCOMP_PATH", "/etc/agent-sandbox/seccomp.bpf")
# Where session workdirs live. Empty → tempfile's own choice ($TMPDIR, then /tmp). On a dev box /tmp is often tmpfs,
# whose pages are RAM, so point this at real disk there.
SCRATCH_ROOT = os.environ.get("AGENT_SCRATCH_ROOT", "").strip() or None
# How long a workdir no store row knows has to be untouched before boot treats it as abandoned.
SCRATCH_STALE_SECS = float(os.environ.get("AGENT_SCRATCH_STALE_SECS", "7200"))

# ---- the sandbox backend -----------------------------------------------------------------------------------
# `docker` (the default) is a hardened container per conversation through a socket proxy (sandbox_docker.py), what
# the deploy/ and selfhost/ stacks run. `e2b` is the conversation's own microVM on an E2B install, E2B's cloud or an
# org's own (sandbox_e2b.py). `bwrap` is a child of this process, kept for local stacks and the test suite, which set
# it explicitly.
AGENT_SANDBOX_BACKEND = os.environ.get("AGENT_SANDBOX_BACKEND", "docker").strip().lower()
E2B_API_URL = os.environ.get("E2B_API_URL", "")
E2B_SANDBOX_URL = os.environ.get("E2B_SANDBOX_URL", "")
E2B_TEMPLATE = os.environ.get("E2B_TEMPLATE", "")  # empty takes E2BConfig.template, the one default
E2B_SLOTS = int(os.environ.get("E2B_SLOTS", "1") or "1")  # hosts the E2B link fronts; ports move 100 per slot
# Slots taken out by hand, e.g. "2": a dead host stops blocking finds once named here (one secret set, one restart).
E2B_SLOTS_OFF = frozenset(int(s) for s in os.environ.get("E2B_SLOTS_OFF", "").replace(",", " ").split())
# A host that has failed every ask for this long stops blocking finds until it answers again; 0 never.
E2B_SLOT_AUTO_OFF_SECS = int(os.environ.get("E2B_SLOT_AUTO_OFF_SECS", "300") or 0)
# Sandboxes one account may have running at once, across every host; 0 is no cap.
E2B_ACCOUNT_MAX_LIVE = int(os.environ.get("E2B_ACCOUNT_MAX_LIVE", "2") or 0)
# Running sandboxes one E2B host holds before it is full; the pool gauge's alert compares against it, 0 = not named.
E2B_SLOT_CAPACITY = int(os.environ.get("E2B_SLOT_CAPACITY", "0") or 0)
# How long a new sandbox waits for a slot on a full host before "the sandbox host is full"; 0 refuses at once.
E2B_BUSY_WAIT_SECS = float(os.environ.get("E2B_BUSY_WAIT_SECS", "60") or 0)
# The first pause between asks of a full host while a new sandbox waits for a slot.
E2B_BUSY_RETRY_SECS = float(os.environ.get("AGENT_CAPACITY_RETRY_AFTER_SECS", "5") or 5)
# Seconds without a call before a sandbox pauses and gives its memory back to the host. Chat's live window
# (`liveIdleMinutes`, web/config/sandboxTiers.ts) is the same number in minutes; change both together.
E2B_RUN_CODE_IDLE_SECS = int(os.environ.get("E2B_RUN_CODE_IDLE_SECS", "120") or 120)
# Worker threads for sync endpoints and the sandbox MCP's tool calls, which block on the sandbox host for up to the
# run timeout each. anyio's default is 40 for the whole process, and /healthz, a sync endpoint, waits behind them.
THREADPOOL_TOKENS = int(os.environ.get("AGENT_THREADPOOL_TOKENS", "128") or 128)
SANDBOX_POOL_SECS = int(os.environ.get("AGENT_SANDBOX_POOL_SECS", "60"))

# ---- artifacts -----------------------------------------------------------------------------------------------
ARTIFACT_MAX_FILES = int(os.environ.get("AGENT_ARTIFACT_MAX_FILES", "20"))   # 0 turns the download route off
ARTIFACT_DOWNLOAD_MAX_BYTES = int(os.environ.get("AGENT_ARTIFACT_DOWNLOAD_MAX_BYTES", "4194304"))  # 4MB

# ---- the store, identity and retention ------------------------------------------------------------------------
DB_PATH = os.environ.get("AGENT_DB_PATH", str(Path.home() / ".agent-service" / "tasks.db"))
TASKS_DATABASE_URL = os.environ.get("AGENT_TASKS_DATABASE_URL") or None
SUBJECT_MAX_CHARS = int(os.environ.get("AGENT_SUBJECT_MAX_CHARS", "64"))     # bounded: it is a store key
# Old task rows (written by an earlier version of this service) are deleted this long after their last update.
TASK_RETENTION_SECS = int(os.environ.get("AGENT_TASK_RETENTION_SECS", "2592000"))  # 30d; 0 = keep forever
RETENTION_SWEEP_SECS = int(os.environ.get("AGENT_RETENTION_SWEEP_SECS", "3600"))
CORPUS_RETENTION_SECS = int(os.environ.get("AGENT_CORPUS_RETENTION_SECS", "7776000"))  # 90d; 0 = keep forever
# A conversation's workspace unused this long is removed, files and all: its workdir here and its sandbox.
SESSION_IDLE_SECS = int(os.environ.get("AGENT_SESSION_IDLE_SECS", "14400"))          # 4h
SESSION_SWEEP_SECS = int(os.environ.get("AGENT_SESSION_SWEEP_SECS", "900"))          # 15m
METRICS_TOKEN = os.environ.get("AGENT_METRICS_TOKEN", "")                     # if set, /metrics requires it

# ---- auth (chat's) -------------------------------------------------------------------------------------------
WEBUI_SECRET_KEY = os.environ.get("WEBUI_SECRET_KEY", "")
AUTH_DISABLED = os.environ.get("AGENT_AUTH_DISABLED", "") == "1"        # dev only
# On, a token with no `exp` is refused. The compose stacks turn it on: web mints each token from the key with a
# five-minute `exp`. Off by default for a deployment whose operator-minted AGENT_SERVICE_TOKEN may carry none.
AUTH_REQUIRE_EXP = os.environ.get("AGENT_AUTH_REQUIRE_EXP", "") == "1"
# The sandbox is for signed-in accounts. Chat's token is one shared service token and the subject is a hash, so only
# chat can tell a guest from an account; it says so in X-Agent-Account. On unless AGENT_REQUIRE_ACCOUNT=0; the dev
# bypass skips it, since it skips auth altogether.
REQUIRE_ACCOUNT = os.environ.get("AGENT_REQUIRE_ACCOUNT", "1") != "0" and not AUTH_DISABLED

_SUBJECT_STRIP = re.compile(r"[^A-Za-z0-9._:-]")


def _caller_of(principal: str) -> str:
    """The authenticated half of a principal — everything before the first `/`."""
    return principal.split("/", 1)[0]


def _principal(caller: str, asserted: str | None) -> str:
    """The identity a request is attributed to: `caller` or `caller/<subject>`.

    `caller` came out of a signed token, so it is authenticated. `asserted` did not — it is whatever the caller put
    in X-Agent-Subject — so it is namespaced under the caller and can never name another token's sandboxes.

    Junk is sanitised, not refused: a malformed subject loses the attribution, not the call. Anything that is not a
    string is not a subject: called directly (tests), the parameter still holds FastAPI's `Header` sentinel."""
    if not asserted or not isinstance(asserted, str):
        return caller
    s = _SUBJECT_STRIP.sub("", asserted.strip())[:SUBJECT_MAX_CHARS]
    return f"{caller}/{s}" if s else caller


def require_user(authorization: str | None = Header(default=None),
                 x_agent_subject: str | None = Header(default=None)) -> str:
    """Validate chat's bearer JWT and return the principal (`_principal`)."""
    if AUTH_DISABLED:
        # Dev bypass: explicit, and never on in a shared deploy (/healthz says "disabled(dev)").
        return _principal("dev-bypass-user", x_agent_subject)
    if not isinstance(authorization, str) or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "missing bearer token (shared OpenWebUI auth required)")
    token = authorization.split(" ", 1)[1]
    try:
        import jwt  # PyJWT
    except ImportError as e:  # fail closed
        raise HTTPException(500, "auth library unavailable") from e
    if not WEBUI_SECRET_KEY:
        # Fail closed: no secret configured and auth not explicitly disabled → refuse, don't wave through.
        raise HTTPException(503, "WEBUI_SECRET_KEY not configured — cannot validate shared auth")
    try:
        claims = jwt.decode(token, WEBUI_SECRET_KEY, algorithms=["HS256"],
                            options={"require": ["exp"]} if AUTH_REQUIRE_EXP else {})
    except Exception as e:
        raise HTTPException(401, f"invalid token: {type(e).__name__}") from e
    who = claims.get("id") or claims.get("sub")
    if not who:
        # A token we cannot attribute is a token we cannot isolate: two such tokens would share one identity.
        raise HTTPException(401, "token carries no id/sub — cannot attribute the request to a user")
    return _principal(str(who), x_agent_subject)


def require_account(x_agent_account: str | None = Header(default=None)) -> None:
    """403 unless the caller says the visitor is signed in, when AGENT_REQUIRE_ACCOUNT is on.
    Like `_principal`, a non-string is the `Header` sentinel from a direct call, and counts as absent."""
    if REQUIRE_ACCOUNT and not (isinstance(x_agent_account, str) and x_agent_account.strip() == "user"):
        raise HTTPException(403, "the sandbox is for signed-in accounts (send X-Agent-Account: user)")


# ---- logs and metrics ------------------------------------------------------------------------------------------
_LOG = bool(int(os.environ.get("AGENT_LOG_JSON", "1")))   # structured JSON logs on by default


def _log_event(event: str, **fields) -> None:
    """One structured JSON line per significant event: ids, states and counts, never a credential. Off-box only
    when AXIOM_TOKEN is set (logsink.py)."""
    if not _LOG:
        return
    rec = {"ts": round(time.time(), 3), "event": event, **fields}
    logsink.stdout_line(rec)
    logsink.emit(rec)


# Started at import, so that no event can be emitted before its sink exists. Costs nothing when AXIOM_TOKEN is unset.
logsink.init("app")

_METRICS_LOCK = threading.Lock()
_METRICS: dict[str, float] = {
    "sandbox_calls_total": 0, "sandbox_call_timeouts_total": 0,
    "sandbox_sessions_deleted_total": 0, "sandbox_sessions_reaped_total": 0,
}


def _metric_inc(name: str, by: float = 1) -> None:
    with _METRICS_LOCK:
        _METRICS[name] = _METRICS.get(name, 0) + by


def _sandbox_log_event(event: str, **fields) -> None:
    """The sandbox MCP server's log: each tool call is also counted for /metrics."""
    if event == "sandbox_mcp.call":
        _metric_inc("sandbox_calls_total")
        if fields.get("outcome") == "timeout":
            _metric_inc("sandbox_call_timeouts_total")
    _log_event(event, **fields)


store = Store(DB_PATH, TASKS_DATABASE_URL)

# ---- the bubblewrap prefix -------------------------------------------------------------------------------------


def _sandbox_prefix(work: str) -> list[str]:
    """The launcher argv `BwrapBackend` prepends to every command (empty when AGENT_SANDBOX=off). Under `bwrap`: the
    whole host read-only, $HOME, /tmp and the data dirs replaced by sized tmpfs (hiding keys, credentials and the
    store), and only the conversation's workdir writable."""
    if SANDBOX == "off":
        return []
    if SANDBOX == "custom":
        import shlex
        return shlex.split(SANDBOX_ARGS)
    if SANDBOX == "bwrap":
        bw = shutil.which("bwrap")
        if not bw:
            raise RuntimeError("AGENT_SANDBOX=bwrap but bwrap is not installed")
        # Hide sensitive dirs with a fresh tmpfs. Over a `--ro-bind / /` root, bwrap can only mount onto an EXISTING
        # dir, so filter to dirs that exist, and always include the store's real parent (DB_PATH). Sized, because a
        # bwrap --tmpfs with no --size defaults to half of RAM and is writable by the sandboxed code. /.fly holds
        # Fly's machine API socket, which a read-only bind does not stop a connect() to.
        store_dir = str(Path(DB_PATH).resolve().parent)
        hide_tmpfs: list[str] = []
        seen: set[str] = set()
        for d in ("/home", "/tmp", "/root", "/srv", "/var", "/.fly", store_dir):  # noqa: S108 — the directories
            # being HIDDEN behind a tmpfs, not paths we write to
            if d and d != "/" and d not in seen and os.path.isdir(d):
                hide_tmpfs += ["--size", str(TMPFS_BYTES), "--tmpfs", d]
                seen.add(d)
        return [
            *_rlimit_prefix(),
            *_seccomp_loader(),
            bw,
            *_seccomp_flags(),
            "--ro-bind", "/", "/",            # whole host visible but READ-ONLY
            *hide_tmpfs,                       # hide $HOME, /tmp, the store — existing dirs only
            "--bind", work, work,             # the ONLY writable path: this conversation's workdir
            "--proc", "/proc", "--dev", "/dev",
            "--unshare-pid", "--unshare-ipc", "--unshare-uts",
            # A user namespace of its own, inside which no further one can be made: nested user namespaces are
            # where most unprivileged kernel exploits get the capabilities they need.
            "--unshare-user", "--disable-userns", "--unshare-cgroup-try",
            "--die-with-parent", "--chdir", work,
        ]
    raise RuntimeError(f"unknown AGENT_SANDBOX={SANDBOX!r} (use off|bwrap|custom)")


def _seccomp_ready() -> bool:
    return os.path.isfile(SECCOMP_PATH)


def _seccomp_loader() -> list[str]:
    """`sh` argv that opens the filter as fd 9 and execs the rest of the line, or [] with no filter. bwrap reads a
    seccomp program only from an open descriptor (`--seccomp FD`), and consumes it, so the code does not inherit it."""
    if _seccomp_ready():
        return ["/bin/sh", "-c", 'exec "$@" 9<"$0"', SECCOMP_PATH]
    if SANDBOX_REQUIRED:
        raise RuntimeError(f"AGENT_SANDBOX_REQUIRED=1 but the seccomp filter {SECCOMP_PATH} is missing")
    return []


def _seccomp_flags() -> list[str]:
    return ["--seccomp", "9"] if _seccomp_ready() else []


def _rlimit_prefix() -> list[str]:
    """`prlimit` argv to prepend to the sandbox, or [] when limits are off or prlimit is missing. bwrap namespaces
    but does not ration, so without this a fork bomb takes the machine down. NPROC is per real uid, shared with the
    app's own threads, hence hundreds rather than tight. RLIMIT_AS is deliberately absent: reservations are not
    residency, and a cap low enough to matter kills legitimate work."""
    if not RLIMIT_ENABLED:
        return []
    pl = shutil.which("prlimit")
    if not pl:
        return []
    return [pl, f"--nproc={RLIMIT_NPROC}", f"--fsize={RLIMIT_FSIZE}", "--core=0", "--"]


# ---- session workdirs (the bwrap backend's workspaces) -----------------------------------------------------------
_SCRATCH_PREFIX = "agent-run-"


def _sandbox_workdir(principal: str, session_id: str) -> str:
    """The conversation's workdir for a sandbox call, created and recorded on first use."""
    existing = store.get_session_workdir(principal, session_id)
    if existing and os.path.isdir(existing):
        work = existing
    else:
        work = tempfile.mkdtemp(prefix=_SCRATCH_PREFIX, dir=SCRATCH_ROOT)
    store.touch_session_workdir(principal, session_id, work)
    return work


def _existing_sandbox_workdir(principal: str, session_id: str) -> str | None:
    """The conversation's workdir if it already has one on this machine; never creates."""
    existing = store.get_session_workdir(principal, session_id)
    return existing if existing and os.path.isdir(existing) else None


def _sweep_stale_scratch(now: float | None = None) -> int:
    """Delete `agent-run-*` directories no store row knows and nothing has touched for SCRATCH_STALE_SECS: the
    residue of a process killed before it could clean up. Returns how many went. Session workdirs the store knows
    are left to the idle reaper."""
    root = Path(SCRATCH_ROOT) if SCRATCH_ROOT else Path(tempfile.gettempdir())
    now = time.time() if now is None else now
    known = store.session_workdir_paths()
    try:
        candidates = sorted(root.glob(_SCRATCH_PREFIX + "*"))
    except OSError:
        return 0
    freed = 0
    for p in candidates:
        if str(p) in known:
            continue
        try:
            if not p.is_dir() or now - p.stat().st_mtime < SCRATCH_STALE_SECS:
                continue
        except OSError:
            continue
        shutil.rmtree(p, ignore_errors=True)
        if not p.exists():
            freed += 1
    return freed


# ---- the backend ---------------------------------------------------------------------------------------------


def _build_sandbox_backend():
    """`AGENT_SANDBOX_BACKEND` picks it. A remote backend missing its config fails at import, so a machine never
    comes up believing it isolates code it would actually run beside its own secrets."""
    if AGENT_SANDBOX_BACKEND == "bwrap":
        return BwrapBackend(sandbox_prefix=lambda work: _sandbox_prefix(work), workdir_for=_sandbox_workdir,
                            existing_workdir=_existing_sandbox_workdir)
    if AGENT_SANDBOX_BACKEND == "docker":
        return _build_docker_backend()
    if AGENT_SANDBOX_BACKEND != "e2b":
        raise RuntimeError(f"AGENT_SANDBOX_BACKEND={AGENT_SANDBOX_BACKEND!r}: bwrap, docker or e2b")
    missing = [k for k, v in (("E2B_API_URL", E2B_API_URL), ("E2B_API_KEY", os.environ.get("E2B_API_KEY", "")))
               if not v]
    if missing:
        raise RuntimeError(f"AGENT_SANDBOX_BACKEND=e2b needs {', '.join(missing)}")
    from sandbox_e2b import E2BBackend, E2BConfig
    return E2BBackend(E2BConfig(api_url=E2B_API_URL, api_key=os.environ["E2B_API_KEY"], sandbox_url=E2B_SANDBOX_URL,
                                template=E2B_TEMPLATE or E2BConfig.template,
                                slots=E2B_SLOTS, off=E2B_SLOTS_OFF, account_max_live=E2B_ACCOUNT_MAX_LIVE,
                                auto_off_secs=E2B_SLOT_AUTO_OFF_SECS,
                                run_code_idle_secs=E2B_RUN_CODE_IDLE_SECS, busy_wait_secs=E2B_BUSY_WAIT_SECS,
                                busy_retry_secs=E2B_BUSY_RETRY_SECS),
                      log_event=lambda event, **fields: _log_event(event, fly_app=os.environ.get("FLY_APP_NAME", ""),
                                                                   **fields))


def _build_docker_backend():
    """A hardened container per conversation through the socket proxy at DOCKER_HOST (sandbox_docker.py), for a
    self-hosted stack with no E2B install. Every sandbox left by an earlier process is removed here, since this one
    has lost their last-use times."""
    missing = [k for k, v in (("DOCKER_HOST", os.environ.get("DOCKER_HOST", "")),
                              ("AGENT_SANDBOX_IMAGE", os.environ.get("AGENT_SANDBOX_IMAGE", ""))) if not v]
    if missing:
        raise RuntimeError(f"AGENT_SANDBOX_BACKEND=docker needs {', '.join(missing)}")
    from sandbox_docker import GVISOR, DockerBackend, DockerConfig, public_reasons, public_refusal
    env = os.environ
    runtime = env.get("AGENT_SANDBOX_RUNTIME", "").strip()
    # A stack strangers can use never runs their code on the host's own kernel.
    reasons = public_reasons(dict(env))
    if reasons and runtime != GVISOR:
        raise RuntimeError(public_refusal(reasons))
    backend = DockerBackend(
        DockerConfig(docker_host=env["DOCKER_HOST"], image=env["AGENT_SANDBOX_IMAGE"],
                     # Set by selfhost/compose.yaml, whose own build makes the image: no registry to take a digest from.
                     allow_tag=env.get("AGENT_SANDBOX_ALLOW_TAG", "") == "1",
                     cpus=float(env.get("AGENT_SANDBOX_CPUS", "1") or 1),
                     memory_mb=int(env.get("AGENT_SANDBOX_MEMORY_MB", "1024") or 1024),
                     pids=int(env.get("AGENT_SANDBOX_PIDS", "256") or 256),
                     tmpfs_mb=int(env.get("AGENT_SANDBOX_TMPFS_MB", "512") or 512),
                     max_per_account=int(env.get("AGENT_SANDBOX_MAX_PER_ACCOUNT", "4") or 4),
                     max_total=int(env.get("AGENT_SANDBOX_MAX_TOTAL", "10") or 10),
                     runtime=runtime),
        log_event=_log_event)
    backend.check_runtime()
    try:
        backend.adopt()
    except Exception as e:  # noqa: BLE001 — the proxy not up yet; the idle sweep removes what is left
        _log_event("sandbox.adopt_failed", detail=str(e)[:300])
    return backend


SANDBOX_BACKEND = _build_sandbox_backend()


def _work_isolated() -> bool:
    """Whether the code runs anywhere but beside this process's secrets. A remote backend is its own microVM or
    container; the host-local runner is isolated only under the bwrap profile."""
    return SANDBOX_BACKEND.name != "bwrap" or SANDBOX == "bwrap"


def _isolation_report() -> dict[str, str]:
    """The /healthz fields that say what isolates the code. Under a remote backend they name it, and the bwrap
    profile's own fields read n/a."""
    if SANDBOX_BACKEND.name != "bwrap":
        na = f"n/a({SANDBOX_BACKEND.name})"
        return {"sandbox": SANDBOX_BACKEND.name, "sandbox_seccomp": na, "rlimits": na}
    return {
        "sandbox": SANDBOX if SANDBOX != "off" else "OFF(no fs isolation)",
        "sandbox_seccomp": ("on" if _seccomp_ready() else "OFF(no syscall filter)") if SANDBOX == "bwrap" else "n/a",
        "rlimits": (f"nproc={RLIMIT_NPROC} fsize={RLIMIT_FSIZE} tmpfs={TMPFS_BYTES}"
                    if RLIMIT_ENABLED else "OFF(unrationed)"),
    }


def _forget_sandboxes(principal: str, session_id: str) -> int:
    """Kill a conversation's sandbox. Never raises: a deleted conversation is gone from chat whether or not the
    sandbox host answered, and the idle sweep catches whatever this missed."""
    try:
        return SANDBOX_BACKEND.destroy(principal, session_id)
    except Exception as e:  # noqa: BLE001
        _log_event("sandbox.destroy_failed", error=type(e).__name__)
        return 0


# ---- background upkeep ------------------------------------------------------------------------------------------
_STOP = threading.Event()


def _pruner_loop() -> None:
    """Retention for the rows an earlier version of this service wrote (store.py)."""
    while not _STOP.wait(RETENTION_SWEEP_SECS):
        _prune_once()


def _prune_once() -> None:
    if TASK_RETENTION_SECS > 0:
        try:
            d = store.prune(TASK_RETENTION_SECS)
            if d:
                _log_event("store.pruned", deleted=d, older_than_s=TASK_RETENTION_SECS)
        except Exception as e:  # noqa: BLE001
            _log_event("store.prune_failed", error=type(e).__name__)
    if CORPUS_RETENTION_SECS > 0:
        try:
            dc = store.prune_corpus(CORPUS_RETENTION_SECS)
            if dc:
                _log_event("store.corpus_pruned", deleted=dc, older_than_s=CORPUS_RETENTION_SECS)
        except Exception as e:  # noqa: BLE001
            _log_event("store.corpus_prune_failed", error=type(e).__name__)


def _session_reaper_loop() -> None:
    while not _STOP.wait(SESSION_SWEEP_SECS):
        _reap_sessions_once()


def _reap_sessions_once() -> None:
    """Idle-expire session workdirs, then the sandbox host's idle sandboxes, by the same limit."""
    try:
        expired = store.prune_idle_sessions(SESSION_IDLE_SECS)
        for _user, _sid, wd in expired:
            shutil.rmtree(wd, ignore_errors=True)
        if expired:
            _metric_inc("sandbox_sessions_reaped_total", len(expired))
            _log_event("session.reaped", count=len(expired), older_than_s=SESSION_IDLE_SECS)
    except Exception as e:  # noqa: BLE001
        _log_event("session.reap_failed", error=type(e).__name__)
    _sweep_sandboxes()


def _sweep_sandboxes() -> list[str]:
    """One idle pass over the sandbox host: a sandbox unused for SESSION_IDLE_SECS is killed, files and all. A
    remote sandbox has no session row, so the backend reads the host's own timestamps rather than the store."""
    try:
        killed = SANDBOX_BACKEND.sweep(SESSION_IDLE_SECS)
    except Exception as e:  # noqa: BLE001
        _log_event("sandbox.sweep_failed", error=type(e).__name__)
        return []
    if killed:
        _log_event("sandbox.reaped", count=len(killed), older_than_s=SESSION_IDLE_SECS)
    return killed


def _sandbox_pool_tick() -> dict[int, int]:
    """One reading of the sandbox hosts' load: a `sandbox.pool` line per host that answered, with its running
    sandboxes and E2B_SLOT_CAPACITY, which the pool alert reads. A bwrap backend has no hosts."""
    try:
        load = SANDBOX_BACKEND.pool_load()
    except Exception as e:  # noqa: BLE001
        _log_event("sandbox.pool_failed", error=type(e).__name__)
        return {}
    for slot, running in load.items():
        _log_event("sandbox.pool", fly_app=os.environ.get("FLY_APP_NAME", ""), slot=slot, running=running,
                   capacity=E2B_SLOT_CAPACITY)
    return load


def _sandbox_pool_loop() -> None:
    while not _STOP.wait(SANDBOX_POOL_SECS):
        _sandbox_pool_tick()


# A process that stops answering its own /healthz exits, so its supervisor (Fly, systemd) restarts it. Off where
# nothing would restart it (a plain local run).
WATCHDOG_SECS = int(os.environ.get("AGENT_WATCHDOG_SECS", "20" if FLY_MACHINE_ID else "0") or 0)
WATCHDOG_MISSES = 3
WATCHDOG_TIMEOUT_SECS = 10.0
WATCHDOG_URL = "http://127.0.0.1:8731/healthz"   # deploy/Dockerfile's CMD port


def _watchdog_probe() -> bool:
    import httpx
    try:
        return httpx.get(WATCHDOG_URL, timeout=WATCHDOG_TIMEOUT_SECS).status_code == 200
    except Exception:  # noqa: BLE001 — a refused or timed-out probe is the miss being counted
        return False


def _watchdog_loop(probe: Callable[[], bool] = _watchdog_probe, exit_: Callable[[int], object] = os._exit,
                   stop: threading.Event = _STOP) -> None:
    misses = 0
    while not stop.wait(WATCHDOG_SECS):
        if probe():
            misses = 0
            continue
        misses += 1
        _log_event("watchdog.miss", misses=misses, of=WATCHDOG_MISSES)
        if misses >= WATCHDOG_MISSES:
            _log_event("watchdog.exit", misses=misses, interval_s=WATCHDOG_SECS)
            exit_(1)
            return


def _widen_thread_pool() -> None:
    """Raise the event loop's thread limit to THREADPOOL_TOKENS. Must run on the loop, so the lifespan calls it."""
    import anyio.to_thread
    anyio.to_thread.current_default_thread_limiter().total_tokens = max(1, THREADPOOL_TOKENS)


_SANDBOX_MCP = build_sandbox_server(
    backend=SANDBOX_BACKEND,
    sandbox_on=_work_isolated,
    principal_for=require_user,
    log_event=_sandbox_log_event,
    idle_secs=SESSION_IDLE_SECS,
)


@asynccontextmanager
async def _lifespan(app: FastAPI):
    """Startup: sweep abandoned workdirs, apply retention, start the background upkeep. A mounted Starlette app's own
    lifespan never runs, so the sandbox MCP transport's task group is entered here."""
    _widen_thread_pool()
    freed = _sweep_stale_scratch()
    if freed:
        _log_event("startup.swept_stale_scratch", dirs=freed)
    if TASK_RETENTION_SECS > 0 or CORPUS_RETENTION_SECS > 0:
        _prune_once()
        threading.Thread(target=_pruner_loop, daemon=True, name="pruner").start()
    threading.Thread(target=_session_reaper_loop, daemon=True, name="session-reaper").start()
    if SANDBOX_POOL_SECS > 0 and SANDBOX_BACKEND.name == "e2b":
        threading.Thread(target=_sandbox_pool_loop, daemon=True, name="sandbox-pool").start()
    if WATCHDOG_SECS > 0:
        threading.Thread(target=_watchdog_loop, daemon=True, name="watchdog").start()
    async with _SANDBOX_MCP.session_manager.run():
        yield
    _STOP.set()
    store.close()


app = FastAPI(title="Public AI Sandbox Service", version="0.6.0", lifespan=_lifespan)


# ---- account deletion and merge -----------------------------------------------------------------------------


class MigrateCallerRequest(BaseModel):
    old_subject: str
    new_subject: str


class MigrateCallerResponse(BaseModel):
    migrated: int


@app.post("/callers/migrate", response_model=MigrateCallerResponse)
def migrate_caller(req: MigrateCallerRequest, user: str = Depends(require_user)) -> MigrateCallerResponse:
    """Re-key an anonymous session's rows onto the account signing in, called from the same chat-side sign-in hook
    that re-keys conversations. Scoped to THIS request's own authenticated caller (`_caller_of(user)`), never a value
    the body supplies, so one tenant cannot re-key another's rows. Subjects are sanitised the way `_principal`
    sanitises one: a malformed value just matches zero rows."""
    caller = _caller_of(user)
    old_s = _SUBJECT_STRIP.sub("", req.old_subject.strip())[:SUBJECT_MAX_CHARS]
    new_s = _SUBJECT_STRIP.sub("", req.new_subject.strip())[:SUBJECT_MAX_CHARS]
    return MigrateCallerResponse(**store.migrate_caller(caller, old_s, new_s))


class DeleteCallerRequest(BaseModel):
    subject: str = ""


class DeleteCallerResponse(BaseModel):
    tasks_deleted: int
    workdirs_deleted: int


@app.post("/callers/delete", response_model=DeleteCallerResponse)
def delete_caller(req: DeleteCallerRequest, user: str = Depends(require_user)) -> DeleteCallerResponse:
    """Delete every row and session workdir for ONE principal under the calling caller, and that principal's
    sandboxes: the account-deletion counterpart to migrate_caller. Scoped to THIS request's own authenticated
    caller, never a value the body supplies. A sandbox with no workdir row here (every remote one) is chat's to name
    through /sessions/delete, which it calls for each of the account's conversations."""
    caller = _caller_of(user)
    s = _SUBJECT_STRIP.sub("", req.subject.strip())[:SUBJECT_MAX_CHARS]
    result = store.delete_for_user(caller, s)
    principal = f"{caller}/{s}" if s else caller
    for sid, wd in result["workdirs"]:
        shutil.rmtree(wd, ignore_errors=True)
        _forget_sandboxes(principal, sid)
    return DeleteCallerResponse(
        tasks_deleted=result["tasks_deleted"], workdirs_deleted=len(result["workdirs"])
    )


class DeleteSessionsRequest(BaseModel):
    subject: str = ""
    session_ids: list[str] = Field(default_factory=list, max_length=500)


class DeleteSessionsResponse(BaseModel):
    workdirs_deleted: int
    sandboxes_deleted: int


@app.post("/sessions/delete", response_model=DeleteSessionsResponse)
def delete_sessions(req: DeleteSessionsRequest, user: str = Depends(require_user)) -> DeleteSessionsResponse:
    """Chat deleted these conversations, so their files go too: the session workdir here and each conversation's
    sandbox on the sandbox host. Scoped to this request's own caller as `delete_caller` is, so a guessed
    conversation id under another token names nothing."""
    caller = _caller_of(user)
    s = _SUBJECT_STRIP.sub("", req.subject.strip())[:SUBJECT_MAX_CHARS]
    principal = f"{caller}/{s}" if s else caller
    ids = [i for i in (x.strip() for x in req.session_ids) if i and len(i) <= 200]
    workdirs = store.delete_sessions(principal, ids)
    for wd in workdirs:
        shutil.rmtree(wd, ignore_errors=True)
    killed = sum(_forget_sandboxes(principal, sid) for sid in ids)
    _metric_inc("sandbox_sessions_deleted_total", len(ids))
    return DeleteSessionsResponse(workdirs_deleted=len(workdirs), sandboxes_deleted=killed)


# ---- artifact download ---------------------------------------------------------------------------------------
_ARTIFACT_STREAM_CHUNK_BYTES = 65536   # per-chunk read size: bounds peak per-request memory to one chunk


def _downloadable(rel_parts: tuple[str, ...]) -> bool:
    """Whether a workspace path, as its parts, names something inside the workspace at all."""
    return bool(rel_parts) and rel_parts != (".",)


def _resolve_artifact_path(work: str, filename: str) -> tuple[str, int, int] | None:
    """(path, dev, ino) for one artifact download, or None if `filename` isn't a safe, existing, regular file inside
    `work`.

    `os.path.realpath` resolves every symlink in `filename` at this instant, including an intermediate directory
    symlink, so `work/link-out -> /etc` plus a request for `link-out/passwd` is caught here. That is a check, not a
    lock: `dev`/`ino` are returned so `_open_artifact_for_streaming` can re-verify, right after its own open(), that
    what it opened is the same file this function approved."""
    # The NUL check comes before any os.path call: os.path raises ValueError on an embedded NUL, and `filename` is
    # straight off the URL (%00 decodes to a real NUL byte).
    if not filename or "\x00" in filename or os.path.isabs(filename) or ".." in Path(filename).parts:
        return None
    work_real = os.path.realpath(work)
    resolved = os.path.realpath(os.path.join(work, filename))
    if not resolved.startswith(work_real + os.sep):
        return None
    if not _downloadable(Path(os.path.relpath(resolved, work_real)).parts):
        return None
    try:
        st = os.lstat(resolved)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    return resolved, st.st_dev, st.st_ino


def _open_artifact_for_streaming(path: str, cap: int, expected_dev: int, expected_ino: int):
    """(fh, size, oversize). fh is an open file positioned at 0 that the caller closes, and `size` its exact length,
    from the same identity-verifying fstat. fh is None for anything short of a clean, in-budget regular-file open;
    oversize separates "over cap" from every other None case.

    O_NOFOLLOW blocks the final component from being a symlink; the dev/ino comparison catches an intermediate
    directory swapped to a symlink after `_resolve_artifact_path`'s check. O_NONBLOCK keeps a FIFO the code made
    (`mkfifo` is ordinary sandboxed access) from hanging the request's thread on open."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None, 0, False
    fh = None
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != (expected_dev, expected_ino):
            return None, 0, False
        if fst.st_size > cap:
            return None, 0, True
        fh = os.fdopen(fd, "rb")            # ownership of fd transfers here; the finally below reflects that
        return fh, fst.st_size, False
    except OSError:
        return None, 0, False
    finally:
        if fh is None:
            os.close(fd)


def _stream_artifact_chunks(fh):
    """Read `fh` in bounded chunks until EOF, then close it, whether the transfer finishes or Starlette tears it
    down early on a client disconnect (a generator's `finally` runs on `GeneratorExit` too)."""
    try:
        while True:
            chunk = fh.read(_ARTIFACT_STREAM_CHUNK_BYTES)
            if not chunk:
                return
            yield chunk
    finally:
        fh.close()


def _content_disposition(filename: str) -> str:
    """RFC 6266 attachment header for a name the code chose, i.e. attacker-influenced: an ASCII fallback with
    control chars, quotes and backslashes neutralised (a raw CR or LF is a response-splitting primitive) plus the
    percent-encoded UTF-8 form."""
    safe_ascii = "".join(c if (32 <= ord(c) < 127 and c not in '"\\') else "_" for c in filename) or "artifact"
    return f'attachment; filename="{safe_ascii}"; filename*=UTF-8\'\'{quote(filename)}'


def _routing_headers(fly_replay_src: object, fly_force_instance_id: object) -> dict[str, str]:
    """The two Fly routing headers `home_machine.replay_target` reads. A non-string is the `Header` sentinel from a
    direct call, and counts as absent."""
    pairs = (("fly-replay-src", fly_replay_src), ("fly-force-instance-id", fly_force_instance_id))
    return {k: v for k, v in pairs if isinstance(v, str)}


def _replay_home(conversation: str | None, headers: dict[str, str], route: str) -> Response | None:
    """A `fly-replay` answer sending this conversation's request to its home machine, or None to serve it here
    (`home_machine.py`). Fly's proxy acts on the header and the body is never seen."""
    target = home_machine.replay_target(conversation, headers, self_id=FLY_MACHINE_ID)
    if target is None:
        return None
    _log_event("sandbox.replay", route=route, to=target)
    return Response(status_code=204, headers={"fly-replay": home_machine.replay_header(target)})


@app.get("/sessions/{session_id}/artifacts/{filename:path}")
def get_artifact(session_id: str, filename: str, user: str = Depends(require_user),
                 fly_replay_src: str | None = Header(default=None),
                 fly_force_instance_id: str | None = Header(default=None)) -> Response:
    """Fetch one file back out of a conversation's workspace, so it can leave the browser as a real download.

    Tenant isolation is get_session_workdir_info's own WHERE clause, keyed on (principal, session_id), never
    session_id alone: a session_id guessed under a different account has no row, so this can't even be used to
    probe whether a given session_id exists.

    `X-Artifact-Session-Expires-At` states when the session's idle reaper will remove it (SESSION_IDLE_SECS past
    its last use)."""
    replay = _replay_home(session_id, _routing_headers(fly_replay_src, fly_force_instance_id), "artifact")
    if replay is not None:
        return replay
    if ARTIFACT_MAX_FILES <= 0:          # 0 means "feature off": the whole download surface goes
        raise HTTPException(404, "no such artifact")
    info = store.get_session_workdir_info(user, session_id)
    if SANDBOX_BACKEND.name != "bwrap":
        # A remote backend keeps no workdir row (only bwrap's _sandbox_workdir writes one), so the conversation's
        # sandbox is found through the backend, keyed on the same (principal, session_id).
        last_used_at = info[1] if info else time.time()
        return _guest_artifact(user, session_id, filename, int(last_used_at + SESSION_IDLE_SECS))
    if not info:
        raise HTTPException(404, "no such session")
    work, last_used_at = info
    expires_at = int(last_used_at + SESSION_IDLE_SECS)
    if not os.path.isdir(work):                # the store row outlived the directory
        raise HTTPException(404, "no such session")
    resolved = _resolve_artifact_path(work, filename)
    if resolved is None:
        raise HTTPException(404, "no such artifact")
    path, dev, ino = resolved
    fh, size, oversize = _open_artifact_for_streaming(path, ARTIFACT_DOWNLOAD_MAX_BYTES, dev, ino)
    if fh is None:
        if oversize:
            raise HTTPException(413, f"artifact exceeds the {ARTIFACT_DOWNLOAD_MAX_BYTES}-byte download cap "
                                      f"(AGENT_ARTIFACT_DOWNLOAD_MAX_BYTES)")
        raise HTTPException(404, "no such artifact")   # e.g. reaped by the idle sweep between resolve and read
    return StreamingResponse(_stream_artifact_chunks(fh), media_type="application/octet-stream", headers={
        "Content-Disposition": _content_disposition(os.path.basename(path)),
        "X-Artifact-Session-Expires-At": str(expires_at),
        "Content-Length": str(size),
    })


def _guest_artifact(user: str, session_id: str, filename: str, expires_at: int) -> Response:
    """The download route under a remote backend: the file is read from the conversation's sandbox through the
    backend, which confines the path to the workspace. A conversation with no sandbox left has nothing to
    download, and none is created to say so."""
    rel = posixpath.normpath(filename) if filename and "\x00" not in filename else ""
    if not rel or posixpath.isabs(rel) or rel == ".." or rel.startswith("../") or not _downloadable(tuple(rel.split("/"))):
        raise HTTPException(404, "no such artifact")
    try:
        h = SANDBOX_BACKEND.find(user, session_id, Tier.RUN_CODE)
    except Exception as e:  # an unreachable sandbox host is an outage, not a missing file
        raise HTTPException(503, f"sandbox unavailable ({type(e).__name__})") from e
    if h is None:
        raise HTTPException(404, "no such session")
    try:
        raw = SANDBOX_BACKEND.read(h, rel, ARTIFACT_DOWNLOAD_MAX_BYTES + 1)
    except SandboxError as e:
        raise HTTPException(404, "no such artifact") from e
    if len(raw) > ARTIFACT_DOWNLOAD_MAX_BYTES:
        raise HTTPException(413, f"artifact exceeds the {ARTIFACT_DOWNLOAD_MAX_BYTES}-byte download cap "
                                  f"(AGENT_ARTIFACT_DOWNLOAD_MAX_BYTES)")
    return Response(raw, media_type="application/octet-stream", headers={
        "Content-Disposition": _content_disposition(posixpath.basename(rel)),
        "X-Artifact-Session-Expires-At": str(expires_at),
    })


# ---- the sandbox MCP server --------------------------------------------------------------------------------


def _bearer_gate(asgi):
    """Refuse an unauthenticated request before the MCP transport reads it, with the same checks and status codes
    as every other route (`require_user`, `require_account`)."""
    async def gated(scope, receive, send):
        if scope["type"] == "http":
            headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
            try:
                require_user(headers.get("authorization"), headers.get("x-agent-subject"))
                require_account(headers.get("x-agent-account"))
            except HTTPException as e:
                await PlainTextResponse(str(e.detail), status_code=e.status_code)(scope, receive, send)
                return
            replay = _replay_home((headers.get("x-agent-session") or "").strip() or None, headers, "mcp")
            if replay is not None:
                await replay(scope, receive, send)
                return
        await asgi(scope, receive, send)
    return gated


app.mount("/mcp", _bearer_gate(sandbox_http_app(_SANDBOX_MCP)))


# ---- health and metrics -------------------------------------------------------------------------------------


@app.get("/healthz")
def healthz() -> dict[str, object]:
    # Unauthenticated (liveness probes need it), so posture only: no paths, no hosts, no tokens.
    return {
        "status": "ok",
        "api": API_VERSION, "build": BUILD_SHA or "unknown",
        "auth": "disabled(dev)" if AUTH_DISABLED else ("configured" if WEBUI_SECRET_KEY else "unconfigured(fails-closed)"),
        "require_account": REQUIRE_ACCOUNT,
        # sandbox, sandbox_seccomp, rlimits: what isolates the code, by backend (_isolation_report).
        **_isolation_report(),
        "sandbox_backend": SANDBOX_BACKEND.name,
        "sandbox_account_max_live": E2B_ACCOUNT_MAX_LIVE or "off",
        # E2B hosts this machine has taken out for failing every ask past E2B_SLOT_AUTO_OFF_SECS; per machine.
        "sandbox_slots_auto_off": getattr(SANDBOX_BACKEND, "auto_off_slots", list)(),
        "sandbox_run_code_idle_s": E2B_RUN_CODE_IDLE_SECS,
        "threadpool_tokens": THREADPOOL_TOKENS,
        "session_idle_s": SESSION_IDLE_SECS,
        "artifacts": "off" if ARTIFACT_MAX_FILES <= 0 else "on",
        "artifact_download_max_bytes": ARTIFACT_DOWNLOAD_MAX_BYTES,
        "persistence": "postgres" if TASKS_DATABASE_URL else "sqlite",
        "metrics_auth": "token" if METRICS_TOKEN else "open",
        # A sink whose own failures are invisible hides the failures it exists to surface.
        "logsink": logsink.stats(),
    }


@app.get("/metrics")
def metrics(authorization: str | None = Header(default=None)) -> PlainTextResponse:
    """Prometheus text-format metrics (aggregate counters only, no per-user data). If AGENT_METRICS_TOKEN is set,
    it is required as a bearer token."""
    if METRICS_TOKEN and not hmac.compare_digest((authorization or "").encode(), f"Bearer {METRICS_TOKEN}".encode()):
        raise HTTPException(401, "metrics require a bearer token")
    with _METRICS_LOCK:
        snap = dict(_METRICS)
    lines = []
    for k, v in snap.items():
        lines.append(f"# TYPE {k} {'counter' if k.endswith('_total') else 'gauge'}")
        lines.append(f"{k} {v}")
    return PlainTextResponse("\n".join(lines) + "\n")
