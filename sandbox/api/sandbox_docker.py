"""Each conversation in a hardened Docker container of its own.

Behind the `SandboxBackend` interface, for a host with Docker. Every call goes to the Docker Engine API at `DOCKER_HOST`, which is the sockguard socket proxy
(`selfhost/sockguard.yaml`), never the raw socket: the backend refuses a `unix://` host, and the proxy refuses a
create that binds a host path, runs privileged, shares a host namespace, adds a capability or passes a device.

- One container per conversation, named from `key_for(principal, conversation)`, so `connect` finds it by name from
  a fresh process and a create race ends in Docker's own name conflict rather than two sandboxes.
- Each container runs as a non-root user with every capability dropped, no-new-privileges, a read-only root
  filesystem, a size-capped tmpfs home holding the workspace, CPU, memory and process limits, a fixed
  environment with nothing from the image's own, and no host mount. The image is pinned by digest (`DockerConfig.image` must carry `@sha256:`).
- No network at all (`NetworkMode: none`).
- The workspace lives in tmpfs, so there is no pause: a stopped container would lose it. `pause` is a no-op, and
  the idle sweep removes a container unused past the limit. A restart of the service leaves the sandboxes running,
  workspaces intact: `adopt`, run at start, keeps each running one with a fresh idle window and removes stopped ones.
  A restart of the Docker daemon or the host stops them, and with them their workspaces.
- The number of sandboxes is capped, per account and in all (`_make_room`): idle ones take memory here, with no
  pause to give it back.
- Files go through `exec` (base64 over argv out, base64 on stdout back), so the proxy needs no archive endpoint.
- `AGENT_SANDBOX_RUNTIME=runsc` runs every sandbox under gVisor (Apache-2.0), which answers the code's system
  calls in its own user-space kernel instead of the host's. `check_runtime`, run at start, proves Docker has it.
  A stack open to the public (`public_reasons`) may not run code on the default runc: the service refuses to start.

Nothing imports this module unless `AGENT_SANDBOX_BACKEND=docker`, and the `docker` package is imported only here.
"""

from __future__ import annotations

import base64
import contextlib
import math
import posixpath
import shlex
import threading
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from sandbox_backend import (
    ExecResult,
    Handle,
    OnWait,
    SandboxAccountLimit,
    SandboxBusy,
    SandboxError,
    Tier,
    key_for,
    owner_for,
    sandbox_env,
)

HOME = "/home/user"
WORK = HOME + "/work"
_BOUNDARY = "\x1e"
_LABEL = "org.aipotluck.sandbox"  # on every container and network this backend makes; `adopt` and `sweep` read it
_PREFIX = "alpha-sbx-"
# Raw bytes per write call. The chunk rides the exec create body as base64 (4/3 of it) beside the command and the
# environment, and sockguard refuses an exec body over 64 KiB (`request_body_too_large`), so 32 KiB leaves room.
_CHUNK = 32 * 1024
# The most one command may print, stdout and stderr together, before it is stopped. The service holds a command's
# whole output, and chat keeps only a few thousand characters of it (sandbox_mcp.py, OUTPUT_MAX_CHARS).
OUTPUT_MAX_BYTES = 1_000_000
_LIST_MAX_BYTES = 4_000_000  # `list`'s own: every path in the workspace, before it is sorted and cut
# Prints its process id, then becomes the command: the id of the process group `_stop` ends.
_WITH_PID = 'echo $$; exec "$@"'
# Unused this long, a sandbox gives way to another account's when the machine is at its cap.
SPARE_AFTER_SECS = 15 * 60
# Used this recently, a sandbox may have been handed to a call that has not run its command yet, so it is not taken.
JUST_USED_SECS = 10
_TIMED_OUT = (124, 137)  # `timeout`'s own exit, and SIGKILL's
# The container's PID 1: stays up, reaps any orphaned process within a minute, and exits on SIGTERM.
_PID1 = "trap 'exit 0' TERM; while :; do sleep 60 & wait $!; done"
GVISOR = "runsc"
_RUNSC_MISSING = (
    "AGENT_SANDBOX_RUNTIME=runsc, but Docker on this host has no runtime named runsc. Install gVisor and register "
    "it with Docker (selfhost/README.md, \"Private and public stacks\": `sudo runsc install` then restart Docker), or unset "
    "AGENT_SANDBOX_RUNTIME on a stack only you and people you trust use."
)


def public_reasons(env: dict[str, str]) -> list[str]:
    """Why this stack lets strangers drive the sandbox: every setting that lets someone without an account here
    chat, or make an account. An organisation's own login (OIDC_* / OAUTH_*) admits only its members, so it is not
    one. Empty for a stack only its operator and the people they add can use."""
    def v(k: str) -> str:
        return env.get(k, "").strip()

    reasons = []
    if v("AUTOMATIC_LOGIN").lower() == "false":
        reasons.append("guest chat is on (AUTOMATIC_LOGIN=false)")
    if v("ALPHA_OPEN_SIGNUP").lower() == "true":
        reasons.append("password sign-up is open to anyone (ALPHA_OPEN_SIGNUP=true)")
    routes = set(v("AGENT_SANDBOX_SIGN_IN_ROUTES").split())
    for route, why in (("email-code", "a mailer is set, so anyone with an email address can sign in by code"),
                       ("google", "anyone with a Google account can sign in"),
                       ("github", "anyone with a GitHub account can sign in"),
                       ("hugging-face", "anyone with a Hugging Face account can sign in")):
        if route in routes:
            reasons.append(why)
    return reasons


# How a public stack may run code: gVisor is the supported strong isolation.
SAFE_RUNTIMES = (
    "Set AGENT_SANDBOX_RUNTIME=runsc to run each sandbox under gVisor (selfhost/README.md, \"Private and public "
    "stacks\")",
)


def public_refusal(reasons: list[str]) -> str:
    """The start-up error for a public stack on runc: what makes it public, and how to run it safely."""
    return (
        "the code sandbox will not run strangers' code on the host's own kernel: this stack is open to the public ("
        + "; ".join(reasons) + "). " + "; or ".join(SAFE_RUNTIMES) + "; or close the stack to the public."
    )



def workspace_path(rel: str) -> str:
    """`rel` as an absolute path inside WORK, or SandboxError. Lexical only."""
    if not rel or "\x00" in rel or rel.startswith("/"):
        raise SandboxError(f"{rel!r} is outside the workspace")
    target = posixpath.normpath(posixpath.join(WORK, rel))
    if target != WORK and not target.startswith(WORK + "/"):
        raise SandboxError(f"{rel!r} is outside the workspace")
    return target

@dataclass
class DockerConfig:
    docker_host: str  # tcp://sockguard:2375; never unix://, which would be the raw socket
    image: str  # repo@sha256:...; a tag alone could change under a running deployment
    allow_tag: bool = False  # a tag is accepted when the operator's own build made it (the self-host compose file)
    user: str = "1000:1000"
    cpus: float = 1.0
    memory_mb: int = 1024
    pids: int = 256
    tmpfs_mb: int = 512  # the home directory, which holds the workspace
    max_per_account: int = 4  # sandboxes one account may have at once; 0 is no cap
    max_total: int = 10  # sandboxes on this machine at once, everyone's together; 0 is no cap
    runtime: str = ""  # "" is Docker's default (runc); "runsc" is gVisor
    api_version: str = "1.43"  # pinned, so the client never asks /version first

    def __post_init__(self) -> None:
        if not self.docker_host.startswith("tcp://"):
            raise ValueError("DOCKER_HOST for the docker sandbox is the socket proxy's tcp:// address, never a socket")
        if "@sha256:" not in self.image and not self.allow_tag:
            raise ValueError("AGENT_SANDBOX_IMAGE is pinned by digest (name@sha256:...)")
        if self.runtime not in ("", GVISOR):
            raise ValueError(f"AGENT_SANDBOX_RUNTIME is {GVISOR} (gVisor) or unset, not {self.runtime!r}")


def _status(e: BaseException) -> int | None:
    return getattr(e, "status_code", None)


def _name(key: str) -> str:
    return _PREFIX + key


class DockerBackend:
    name = "docker"

    def __init__(self, cfg: DockerConfig, *, client: Any = None, log_event: Callable[..., None] | None = None):
        if client is None:
            import docker  # lazy: only this backend needs the package

            client = docker.APIClient(base_url=cfg.docker_host, version=cfg.api_version, timeout=600)
        self._api = client
        self._cfg = cfg
        self._log_event = log_event
        self._key_locks = [threading.Lock() for _ in range(64)]
        self._last_use: dict[str, float] = {}  # key -> wall time of its last connect; lost on restart, as is the sandbox
        self._clock: Callable[[], float] = time.time
        self._room_lock = threading.Lock()  # one create at a time counts the sandboxes and adds its own
        self._running: Counter[str] = Counter()  # key -> commands running in it now
        self._leaving: set[str] = set()  # keys `_make_room` is removing now
        self._running_lock = threading.Lock()  # held to pick a sandbox to remove, and to mark one used

    def _log(self, event: str, **fields: object) -> None:
        if self._log_event is not None:
            self._log_event(event, **fields)

    # -- the container's shape --------------------------------------------------------------------------------

    def host_config(self, tier: Tier, network: str = "none") -> dict[str, Any]:
        """The create body's HostConfig. Everything a sandbox may have is here; anything absent is Docker's default
        of none (no binds, no devices, no added capabilities)."""
        c = self._cfg
        return {
            "Privileged": False,
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges:true"],
            "ReadonlyRootfs": True,
            "Tmpfs": {
                HOME: f"rw,nosuid,nodev,size={c.tmpfs_mb}m,uid={c.user.split(':')[0]},gid={c.user.split(':')[-1]},mode=0700",
                "/tmp": "rw,nosuid,nodev,noexec,size=64m",  # noqa: S108 — inside the sandbox
            },
            "NanoCpus": int(c.cpus * 1e9),
            "Memory": c.memory_mb * 1024 * 1024,
            "MemorySwap": c.memory_mb * 1024 * 1024,  # equal to Memory: no swap on top
            "PidsLimit": c.pids,
            "NetworkMode": network,
            # No Docker init: its PID 1 would keep the image's own ENV lines in /proc/1/environ, readable by the
            # code. `_PID1` reaps instead, started from a clean environment.
            "Init": False,
            "RestartPolicy": {"Name": "no"},
            **({"Runtime": c.runtime} if c.runtime else {}),
        }

    def check_runtime(self) -> None:
        """With a runtime set, start one throwaway container under it and remove it, so a stack whose Docker lacks the
        runtime fails at start with the fix, not on someone's first run of code. Raises RuntimeError."""
        c = self._cfg
        if not c.runtime:
            return
        import secrets

        name = f"{_PREFIX}runtime-check-{secrets.token_hex(4)}"
        try:
            created = self._api.create_container(
                c.image, entrypoint=["true"], command=[], user=c.user, environment=self._env(), name=name,
                labels={_LABEL: "1", f"{_LABEL}.role": "runtime-check"}, host_config=self.host_config(Tier.RUN_CODE))
            self._api.start(created["Id"])
        except Exception as e:
            detail = str(e)
            if "not allowlisted" in detail:
                raise RuntimeError(f"the socket proxy refuses runtime {c.runtime}: selfhost/sockguard.yaml lists the "
                                   "runtimes a sandbox may use under allowed_runtimes") from e
            if "runtime" in detail.lower():
                raise RuntimeError(_RUNSC_MISSING) from e
            raise RuntimeError(f"could not start a sandbox under {c.runtime} to check it: {detail[:300]}") from e
        finally:
            with contextlib.suppress(Exception):
                self._api.remove_container(name, force=True)
        self._log("sandbox.runtime_checked", runtime=c.runtime)

    def _labels(self, key: str, tier: Tier, owner: str) -> dict[str, str]:
        return {_LABEL: "1", f"{_LABEL}.key": key, f"{_LABEL}.tier": tier.value, f"{_LABEL}.owner": owner}

    def _env(self) -> list[str]:
        """The code's whole environment: the same fixed set every backend gives (`sandbox_env`), and nothing else."""
        return [f"{k}={v}" for k, v in sandbox_env(HOME).items()]

    # -- lifecycle --------------------------------------------------------------------------------------------

    def _inspect(self, name: str) -> dict | None:
        try:
            return self._api.inspect_container(name)
        except Exception as e:  # a 404 is "none yet"; anything else is the proxy or daemon down
            if _status(e) == 404:
                return None
            raise SandboxError("the sandbox host can't be reached right now; try again in a minute") from e

    def find(self, principal: str, conversation: str, tier: Tier) -> Handle | None:
        key = key_for(principal, conversation)
        with self._running_lock:  # marked used before it is looked up, so `_make_room` can't pick it in between
            if key in self._leaving:  # gone; `_create` waits for the removal to finish
                return None
            self._last_use[key] = self._clock()
        info = self._inspect(_name(key))
        if info is None:
            self._last_use.pop(key, None)
            return None
        labels = info.get("Config", {}).get("Labels") or {}
        if labels.get(f"{_LABEL}.tier") != tier.value:
            raise SandboxError("this conversation's sandbox was made for another tier")
        if not (info.get("State") or {}).get("Running"):
            # Stopped (a daemon restart, an OOM kill): its tmpfs workspace is gone, so start clean.
            self._remove(key)
            return None
        return Handle(key=key, tier=tier, ref=info["Id"])

    def connect(self, principal: str, conversation: str, tier: Tier, *, on_wait: OnWait | None = None,
                cancelled: Callable[[], bool] | None = None, tool: str | None = None) -> Handle:
        key = key_for(principal, conversation)
        with self._key_locks[hash(key) % len(self._key_locks)]:
            found = self.find(principal, conversation, tier)
            if found is not None:
                return found
            return self._create(key, tier, owner_for(principal), principal, conversation)

    def _create(self, key: str, tier: Tier, owner: str, principal: str = "", conversation: str = "") -> Handle:
        c = self._cfg
        try:
            with self._room_lock:
                self._make_room(key, owner)
                created = self._api.create_container(
                    c.image,
                    entrypoint=["env", "-i", *self._env(), "sh", "-c", _PID1],
                    command=[],
                    user=c.user,
                    working_dir=HOME,
                    environment=self._env(),
                    labels=self._labels(key, tier, owner),
                    name=_name(key),
                    hostname="sandbox",
                    host_config=self.host_config(tier),
                )
        except (SandboxAccountLimit, SandboxBusy):  # no room, and nothing was made
            raise
        except Exception as e:  # 409: another thread or process made it first
            if _status(e) == 409:  # another thread or process made it first: use that one
                info = self._inspect(_name(key))
                if info is not None:
                    self._last_use[key] = self._clock()
                    return Handle(key=key, tier=tier, ref=info["Id"])
            self._log("sandbox.create_failed", tier=tier.value, status=_status(e), detail=str(e)[:300])
            self._remove(key)
            raise SandboxError("the sandbox could not be started; try again") from e
        cid = created["Id"]
        try:
            self._api.start(cid)
        except Exception as e:  # left in place, the stopped container is what the next connect's 409 would find
            self._log("sandbox.start_failed", tier=tier.value, status=_status(e), detail=str(e)[:300])
            self._remove(key)
            raise SandboxError("the sandbox could not be started; try again") from e
        h = Handle(key=key, tier=tier, ref=cid)
        self._last_use[key] = self._clock()
        # From the home directory: an exec whose working directory does not exist yet fails before it runs.
        res = self._run(h, ["mkdir", "-p", WORK], 30, workdir=HOME)
        if res.code != 0:
            self._log("sandbox.create_failed", tier=tier.value, status=res.code, detail=res.stderr[:300])
            self._remove(key)
            raise SandboxError("the sandbox could not be started; try again")
        return h

    def _make_room(self, key: str, owner: str) -> None:
        """Hold both caps before a sandbox is added. Over its own cap an account loses its longest unused sandbox, files
        and all. At the machine's cap the longest unused one of anybody's goes once it is SPARE_AFTER_SECS idle. One
        with a command running, or used a moment ago, is not taken; with none to take, the person is told why there is no new one."""
        c = self._cfg
        boxes: dict[str, tuple[str, float]] = {}  # key -> its account and when it was made; -inf once stopped
        for info in self._ours():
            labels = info.get("Labels") or {}
            k = labels.get(f"{_LABEL}.key", "")
            if not k or k == key or labels.get(f"{_LABEL}.role"):
                continue
            made = float(info.get("Created", self._clock()))
            boxes[k] = (labels.get(f"{_LABEL}.owner", ""), made if info.get("State") == "running" else -math.inf)

        def used(k: str) -> float:  # read when asked: it may have been used since the list above was made
            made = boxes[k][1]
            return made if made == -math.inf else self._last_use.get(k, made)

        def free(cap: int, among: list[str], idle: float) -> bool:
            over = len(among) - cap + 1
            with self._running_lock:
                now = self._clock()
                spare = sorted((k for k in among if not self._running[k] and now - used(k) >= idle), key=used)
                if len(spare) < over:
                    return False
                going = spare[:max(0, over)]
                self._leaving.update(going)
            try:
                for k in going:
                    self._remove(k)
                    del boxes[k]
            finally:
                with self._running_lock:
                    self._leaving.difference_update(going)
            return True

        mine = [k for k, (o, _) in boxes.items() if o == owner]
        if c.max_per_account > 0 and not free(c.max_per_account, mine, JUST_USED_SECS):
            self._log("sandbox.account_cap", owner=owner, live=len(mine), cap=c.max_per_account)
            raise SandboxAccountLimit(
                f"This account already has {c.max_per_account} code sandboxes in use in other conversations, "
                "which is the most it can have at once. Try again in a few seconds, or when a command in one finishes, "
                "or carry on in one of those conversations.")
        if c.max_total > 0 and not free(c.max_total, list(boxes), SPARE_AFTER_SECS):
            self._log("sandbox.total_cap", live=len(boxes), cap=c.max_total)
            raise SandboxBusy(
                f"This server already has {c.max_total} code sandboxes in use, which is the most it allows at once. One "
                f"left unused for {SPARE_AFTER_SECS // 60} minutes makes room for a new one, so try again in a few "
                "minutes.")

    def _remove(self, key: str) -> bool:
        """Remove the key's container, and the network an earlier version may have made for it. True if the sandbox
        container went."""
        gone = False
        try:
            self._api.remove_container(_name(key), force=True)
            gone = True
        except Exception as e:  # 404: already gone
            if _status(e) != 404:
                raise SandboxError("a sandbox of this conversation could not be removed; the idle sweep will retry") from e
        self._remove_network(_name(key))
        self._last_use.pop(key, None)
        return gone

    def _remove_container(self, info: dict) -> bool:
        """Remove a container an earlier version made beside a sandbox (an egress proxy, labelled with a role), by its
        id. False for a sandbox's own container, which `_remove` takes by name."""
        if not (info.get("Labels") or {}).get(f"{_LABEL}.role"):
            return False
        with contextlib.suppress(Exception):
            self._api.remove_container(info["Id"], force=True)
        return True

    def _remove_network(self, net: str) -> None:
        try:
            self._api.remove_network(net)
        except Exception as e:  # noqa: BLE001 — none for a run-code sandbox; adopt takes any other leftover
            if _status(e) != 404:
                self._log("sandbox.network_remove_failed", detail=str(e)[:300])

    def destroy(self, principal: str, conversation: str) -> int:
        return int(self._remove(key_for(principal, conversation)))

    def kill(self, h: Handle) -> None:
        self._remove(h.key)

    def pause(self, h: Handle) -> None:
        """Nothing: the workspace is tmpfs, which a stopped container loses. The idle sweep removes it later."""

    def _ours(self) -> list[dict]:
        return self._api.containers(all=True, filters={"label": [f"{_LABEL}=1"]})

    def sweep(self, older_than_secs: float) -> list[str]:
        """Remove every sandbox of ours unused for longer than the limit, returning their keys. Last use is this
        process's last connect, or the container's creation for one it has not seen since starting."""
        now = self._clock()
        killed: list[str] = []
        for info in self._ours():
            labels = info.get("Labels") or {}
            key = labels.get(f"{_LABEL}.key", "")
            if not key or key in killed:
                continue
            unused = now - self._last_use.get(key, float(info.get("Created", now)))
            if unused > older_than_secs:
                with contextlib.suppress(SandboxError):
                    # A container an earlier version left behind with no sandbox of its own goes on its own.
                    if self._remove_container(info) or self._remove(key):
                        killed.append(key)
        return killed

    def adopt(self) -> tuple[int, int]:
        """Run at service start. A sandbox still running keeps its workspace, so it is kept, and its idle time counts
        from now: the restarted service lost its last use, and the sweep removes it once it is unused past the limit.
        A stopped one (a daemon or host restart) has lost its tmpfs and is removed, as is anything an earlier version
        left beside a sandbox, and every network this backend made. Returns (kept, removed)."""
        kept = removed = 0
        now = self._clock()
        for info in self._ours():
            key = (info.get("Labels") or {}).get(f"{_LABEL}.key", "")
            if self._remove_container(info):
                removed += 1
            elif key and info.get("State") == "running":
                self._last_use[key] = now
                kept += 1
            elif key and self._remove(key):
                removed += 1
        for net in self._api.networks(filters={"label": [f"{_LABEL}=1"]}):
            self._remove_network(net.get("Name", ""))
        self._log("sandbox.adopted", kept=kept, removed=removed)
        return kept, removed

    def pool_load(self) -> dict[int, int]:
        return {1: sum(1 for i in self._ours() if i.get("State") == "running")}

    # -- commands ---------------------------------------------------------------------------------------------

    def _exec(self, h: Handle, argv: list[str], *, workdir: str = WORK) -> str:
        # `env -i`: an image's own ENV lines (a base image's GPG_KEY, say) would otherwise reach every command,
        # since Docker merges a container's environment into the image's and has no way to drop a name.
        return self._api.exec_create(h.ref, ["env", "-i", *self._env(), *argv], stdout=True,
                                     stderr=True, user=self._cfg.user, workdir=workdir)["Id"]

    def exec(self, h: Handle, argv: list[str], timeout: float, *, stdin: str | None = None,
             limit: int = OUTPUT_MAX_BYTES) -> ExecResult:
        cmd = shlex.join(argv)
        if stdin is not None:
            self.write(h, ".stdin", stdin.encode())
            cmd = f"{cmd} < .stdin; s=$?; rm -f .stdin; exit $s"
        return self._run(h, ["sh", "-c", cmd], timeout, limit=limit)

    def _output(self, h: Handle, eid: str, limit: int) -> tuple[bytes, bytes, bool]:
        """The exec's stdout and stderr as they arrive, and whether it was stopped for printing past `limit` bytes."""
        out, err = bytearray(), bytearray()
        pid: int | None = None
        cut = False
        stream = self._api.exec_start(eid, stream=True, demux=True)
        try:
            for o, e in stream:
                out += o or b""
                err += e or b""
                if pid is None and b"\n" in out:  # `_WITH_PID`'s line, which comes before anything the command prints
                    first, _, rest = out.partition(b"\n")
                    pid = int(first) if first.isdigit() else 0  # 0: Docker's own words for an exec that never started
                    out = rest if pid else out
                if len(out) + len(err) > limit:
                    cut = True
                    break
        finally:
            # Closed rather than read to its end: a process that left the command's group can print for ever. The
            # stream's own close leaves the connection open, and while it is open Docker waits to send the rest and
            # reports no later command in the container as ended, so the response is closed too, before the kill.
            with contextlib.suppress(Exception):
                stream.close()
            stream._response.close()
        if cut:
            self._stop(h, pid)
            return bytes(out[:limit]), bytes(err[:limit]), True
        return bytes(out), bytes(err), False

    def _stop(self, h: Handle, pid: int | None) -> None:
        """Kill the command and everything in its process group. One that can't be reached ends at its own timeout."""
        try:
            if not pid:
                raise ValueError("the command's process id never arrived")
            self._api.exec_start(self._exec(h, ["sh", "-c", 'kill -s KILL -- "-$1"', "_", str(pid)], workdir=HOME))
        except Exception as e:  # noqa: BLE001 — the output is already let go, which is what protects the service
            self._log("sandbox.stop_failed", detail=str(e)[:300])

    def _run(self, h: Handle, argv: list[str], timeout: float, *, workdir: str = WORK,
             limit: int = OUTPUT_MAX_BYTES) -> ExecResult:
        secs = max(1, int(timeout))
        with self._running_lock:
            self._running[h.key] += 1
        t0 = time.monotonic()
        try:
            eid = self._exec(h, ["sh", "-c", _WITH_PID, "_", "timeout", "-s", "KILL", str(secs), *argv],
                             workdir=workdir)
            out, err, cut = self._output(h, eid, limit)
            code = None if cut else self._api.exec_inspect(eid).get("ExitCode")
        except Exception as e:  # the proxy or daemon down, said in words the model can pass on
            raise SandboxError("the sandbox can't be reached right now; try again in a minute") from e
        finally:
            with self._running_lock:
                self._running[h.key] -= 1
                if not self._running[h.key]:
                    del self._running[h.key]
            if h.key in self._last_use:  # unused from the command's end, not its start
                self._last_use[h.key] = self._clock()
        ms = int((time.monotonic() - t0) * 1000)
        stdout, stderr = out.decode("utf-8", "replace"), err.decode("utf-8", "replace")
        if cut:
            return ExecResult(stdout, stderr, None, ms, cut=True)
        if code in _TIMED_OUT and ms >= secs * 1000 - 500:
            return ExecResult(stdout, stderr, None, ms, timed_out=True)
        return ExecResult(stdout, stderr, code, ms)

    def _resolved(self, h: Handle, rel: str) -> str:
        target = workspace_path(rel)
        res = self.exec(h, ["realpath", "-m", "--", target], 15)
        real = res.stdout.strip()
        if res.code != 0 or (real != WORK and not real.startswith(WORK + "/")):
            raise SandboxError(f"{rel!r} is outside the workspace")
        return real

    # -- files ------------------------------------------------------------------------------------------------

    def read(self, h: Handle, path: str, limit: int) -> bytes:
        real = self._resolved(h, path)
        res = self.exec(h, ["sh", "-c", 'test -f "$1" || exit 3; head -c "$2" -- "$1" | base64 -w0',
                            "_", real, str(int(limit))], 60, limit=4 * (int(limit) // 3 + 1) + 1024)
        if res.code == 3:
            raise SandboxError(f"{path!r} is not a file in the workspace")
        if res.code != 0:
            raise SandboxError(f"{path!r} could not be read")
        return base64.b64decode(res.stdout)[:limit]

    def write(self, h: Handle, path: str, data: bytes) -> None:
        real = self._resolved(h, path)
        first = self.exec(h, ["sh", "-c", 'test -d "$1" && exit 3; mkdir -p -- "$(dirname -- "$1")" && : > "$1"',
                              "_", real], 15)
        if first.code == 3 or real == WORK:
            raise SandboxError(f"{path!r} is a directory")
        if first.code != 0:
            raise SandboxError(f"{path!r} could not be written")
        for i in range(0, len(data), _CHUNK):
            chunk = base64.b64encode(data[i:i + _CHUNK]).decode()
            try:
                res = self.exec(h, ["sh", "-c", 'printf %s "$1" | base64 -d >> "$2"', "_", chunk, real], 60)
            except SandboxError:
                res = None
            if res is None or res.code != 0:
                # A part-written file would pass for the whole one in a listing, so it goes.
                with contextlib.suppress(SandboxError):
                    self.exec(h, ["rm", "-f", "--", real], 15)
                raise SandboxError(f"{path!r} could not be written")

    def list(self, h: Handle, limit: int) -> list[tuple[str, int]]:
        res = self.exec(h, ["find", WORK, "-type", "f", "-printf", f"%P\t%s{_BOUNDARY}"], 30, limit=_LIST_MAX_BYTES)
        out: list[tuple[str, int]] = []
        # Whatever follows the last boundary is empty, or a record the limit cut short.
        for rec in res.stdout.split(_BOUNDARY)[:-1]:
            rel, _, size = rec.partition("\t")
            if rel and size.isdigit() and not rel.startswith(".stdin"):
                out.append((rel, int(size)))
        return sorted(out)[:limit]
