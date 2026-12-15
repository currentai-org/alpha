"""The docker sandbox backend against a fake Docker API client.

The fake records every call the backend makes and answers exec from a small table, so these tests pin the create
body's hardening, the network each tier gets, the name a conversation's container is found by, and what cleanup
removes. No CI job runs this backend against the real proxy and daemon."""

from __future__ import annotations

import base64
import contextlib
import itertools
import json
import threading
import tracemalloc
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from sandbox_backend import SandboxAccountLimit, SandboxBusy, SandboxError, Tier, key_for, sandbox_env
from sandbox_docker import (
    JUST_USED_SECS,
    OUTPUT_MAX_BYTES,
    SPARE_AFTER_SECS,
    WORK,
    DockerBackend,
    DockerConfig,
    public_reasons,
    public_refusal,
    workspace_path,
)

IMAGE = "example.org/sandbox@sha256:" + "a" * 64
EXEC_BODY_LIMIT = 65536


@pytest.mark.parametrize("rel", ["", "/etc/passwd", "../x", "a/../../x", "a\x00b"])
def test_a_path_outside_the_workspace_never_reaches_the_container(rel):
    with pytest.raises(SandboxError):
        workspace_path(rel)


def test_a_path_inside_the_workspace_is_kept_inside_it():
    assert workspace_path("a/../b.txt") == f"{WORK}/b.txt"


class ApiError(Exception):
    def __init__(self, status_code: int, msg: str = ""):
        super().__init__(msg or f"status {status_code}")
        self.status_code = status_code


class Frames:
    """docker-py's CancellableStream: frames to iterate, a close, and the response that holds the connection."""

    def __init__(self, frames):
        self.frames, self.closed, self.taken = iter(frames), False, 0
        self.let_go: list[bool] = []
        self._response = SimpleNamespace(close=lambda: self.let_go.append(True))

    def __iter__(self):
        return self

    def __next__(self):
        self.taken += 1
        return next(self.frames)

    def close(self):
        self.closed = True


class FakeApi:
    def __init__(self):
        self.calls: list[tuple[str, tuple, dict]] = []
        self.containers_by_name: dict[str, dict] = {}
        self.networks_by_name: dict[str, dict] = {}
        self.execs: dict[str, dict] = {}
        self.exec_answer = lambda argv: (b"", b"", 0)
        self.files: dict[str, bytes] = {}
        self.fail_inspect: Exception | None = None
        self.runtimes = {"runc"}  # what the daemon has registered; Docker's own create refuses any other

    def _rec(self, call, /, *a, **k):
        self.calls.append((call, a, k))

    def called(self, name):
        return [c for c in self.calls if c[0] == name]

    def inspect_container(self, name):
        self._rec("inspect_container", name)
        if self.fail_inspect:
            raise self.fail_inspect
        if name not in self.containers_by_name:
            raise ApiError(404)
        return self.containers_by_name[name]

    def create_container(self, image, **k):
        self._rec("create_container", image, **k)
        runtime = (k.get("host_config") or {}).get("Runtime")
        if runtime and runtime not in self.runtimes:
            raise ApiError(400, f"unknown or invalid runtime name: {runtime}")
        if k["name"] in self.containers_by_name:
            raise ApiError(409)
        info = {"Id": "c-" + k["name"], "Config": {"Labels": k["labels"]}, "State": {"Running": False},
                "Created": 1000, "Labels": k["labels"], "Name": k["name"]}
        self.containers_by_name[k["name"]] = info
        return {"Id": info["Id"]}

    def start(self, cid):
        self._rec("start", cid)
        for info in self.containers_by_name.values():
            if info["Id"] == cid:
                info["State"] = {"Running": True}

    def remove_container(self, name, force=False):
        self._rec("remove_container", name, force=force)
        if self.containers_by_name.pop(name, None) is None:
            raise ApiError(404)

    def containers(self, all=False, filters=None):
        self._rec("containers", all=all, filters=filters)
        return [{"Labels": i["Labels"], "Created": i["Created"],
                 "State": "running" if i["State"].get("Running") else "exited"} for i in self.containers_by_name.values()]

    def create_network(self, name, **k):
        self._rec("create_network", name, **k)
        if name in self.networks_by_name:
            raise ApiError(409)
        self.networks_by_name[name] = {"Name": name, **k}

    def connect_container_to_network(self, container, net, **k):
        self._rec("connect_container_to_network", container, net, **k)

    def disconnect_container_from_network(self, container, net, **k):
        self._rec("disconnect_container_from_network", container, net, **k)

    def remove_network(self, name):
        self._rec("remove_network", name)
        if self.networks_by_name.pop(name, None) is None:
            raise ApiError(404)

    def networks(self, filters=None):
        self._rec("networks", filters=filters)
        return list(self.networks_by_name.values())

    def exec_create(self, cid, cmd, **k):
        self._rec("exec_create", cid, cmd, **k)
        # sockguard refuses an exec create body over 64 KiB (selfhost/sockguard.yaml's proxy, request_body_too_large).
        if len(json.dumps({"Cmd": cmd, **k})) + 200 > EXEC_BODY_LIMIT:
            raise ApiError(413, "exec denied: request body exceeds 65536 byte limit")
        eid = f"e{len(self.execs)}"
        self.execs[eid] = {"cmd": cmd, **k}
        return {"Id": eid}

    def exec_start(self, eid, stream=False, demux=False):
        self._rec("exec_start", eid, stream=stream, demux=demux)
        cmd = self.execs[eid]["cmd"]
        if not stream and not demux:
            return b""
        out, err, code = self.exec_answer(cmd)
        if not stream:  # docker-py gathers it all
            self.execs[eid]["ExitCode"] = code
            return out if isinstance(out, bytes) else b"".join(out), err
        self.execs[eid]["ExitCode"] = code
        # As Docker frames it: the wrapper's process id first, then stdout and stderr in frames of their own.
        assert 'echo $$; exec "$@"' in cmd, cmd
        chunks = [out] if isinstance(out, bytes) else out
        self.stream = Frames(itertools.chain([(b"4242\n", None)], ((c, None) for c in chunks if c), [(None, err)] if err else []))
        return self.stream

    def exec_inspect(self, eid):
        return {"ExitCode": self.execs[eid].get("ExitCode"), "Running": False}


def backend(api: FakeApi | None = None, **cfg) -> tuple[DockerBackend, FakeApi]:
    api = api or FakeApi()
    conf = {"docker_host": "tcp://sockguard:2375", "image": IMAGE, **cfg}
    return DockerBackend(DockerConfig(**conf), client=api), api


def test_config_refuses_the_raw_socket_and_an_unpinned_image():
    with pytest.raises(ValueError, match="tcp://"):
        DockerConfig(docker_host="unix:///var/run/docker.sock", image=IMAGE)
    with pytest.raises(ValueError, match="digest"):
        DockerConfig(docker_host="tcp://sockguard:2375", image="debian:bookworm-slim")


def test_a_tag_is_accepted_only_when_the_operator_says_their_own_build_made_it():
    cfg = DockerConfig(docker_host="tcp://sockguard:2375", image="alpha-selfhost-agent:latest", allow_tag=True)
    assert cfg.image == "alpha-selfhost-agent:latest"


def test_a_run_code_sandbox_is_created_hardened_with_no_network():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    (_, (image,), k), = api.called("create_container")
    assert image == IMAGE
    assert k["user"] == "1000:1000"
    assert k["name"] == "alpha-sbx-" + key_for("alice", "conv1")
    hc = k["host_config"]
    assert hc["Privileged"] is False
    assert hc["CapDrop"] == ["ALL"]
    assert hc["SecurityOpt"] == ["no-new-privileges:true"]
    assert hc["ReadonlyRootfs"] is True
    assert hc["NetworkMode"] == "none"
    assert hc["Memory"] == hc["MemorySwap"] == 1024 * 1024 * 1024
    assert hc["NanoCpus"] == 1_000_000_000
    assert hc["PidsLimit"] == 256
    assert hc["Init"] is False  # PID 1 is ours, started under env -i, so no image ENV is readable from /proc/1
    assert k["entrypoint"][:2] == ["env", "-i"]
    assert "size=512m" in hc["Tmpfs"]["/home/user"] and "uid=1000" in hc["Tmpfs"]["/home/user"]
    # Nothing from the host: no bind, mount, device or added capability key at all.
    for key in ("Binds", "Mounts", "Devices", "CapAdd", "PidMode", "IpcMode", "UsernsMode", "VolumesFrom"):
        assert key not in hc
    assert not api.called("create_network")
    assert h.tier is Tier.RUN_CODE and h.ref == "c-" + k["name"]
    # The workspace is made, as the sandbox user, before the handle is returned.
    assert api.execs["e0"]["user"] == "1000:1000"
    assert api.execs["e0"]["cmd"][-3:] == ["mkdir", "-p", WORK]
    # From the home directory: Docker refuses an exec whose working directory does not exist yet.
    assert api.execs["e0"]["workdir"] == "/home/user"


def test_limits_come_from_config():
    b, api = backend(cpus=0.5, memory_mb=256, pids=64, tmpfs_mb=100)
    b.connect("alice", "conv1", Tier.RUN_CODE)
    hc = api.called("create_container")[0][2]["host_config"]
    assert (hc["NanoCpus"], hc["Memory"], hc["PidsLimit"]) == (500_000_000, 256 * 1024 * 1024, 64)
    assert "size=100m" in hc["Tmpfs"]["/home/user"]


def test_connect_finds_the_running_sandbox_by_name_instead_of_making_another():
    b, api = backend()
    first = b.connect("alice", "conv1", Tier.RUN_CODE)
    again = b.connect("alice", "conv1", Tier.RUN_CODE)
    assert again.ref == first.ref and len(api.called("create_container")) == 1
    other = b.connect("alice", "conv2", Tier.RUN_CODE)
    assert other.ref != first.ref


def test_a_stopped_sandbox_is_removed_and_replaced_since_its_tmpfs_is_gone():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    next(i for i in api.containers_by_name.values() if i["Id"] == h.ref)["State"] = {"Running": False}
    assert b.find("alice", "conv1", Tier.RUN_CODE) is None
    assert api.called("remove_container")


def test_a_name_conflict_from_a_racing_create_uses_the_winner():
    b, api = backend()
    name = "alpha-sbx-" + key_for("alice", "conv1")
    real_inspect = api.inspect_container
    seen = []

    def inspect(n):
        seen.append(n)
        if len(seen) == 1:
            raise ApiError(404)  # not there when looked for...
        return real_inspect(n)
    api.inspect_container = inspect
    api.containers_by_name[name] = {"Id": "winner", "Config": {"Labels": {}}, "State": {"Running": True},
                                    "Created": 1, "Labels": {}}
    h = b.connect("alice", "conv1", Tier.RUN_CODE)  # ...then made by someone else first
    assert h.ref == "winner"


def test_the_proxy_being_down_is_a_worded_error():
    b, api = backend()
    api.fail_inspect = ApiError(502, "bad gateway")
    with pytest.raises(SandboxError, match="can't be reached"):
        b.connect("alice", "conv1", Tier.RUN_CODE)


def test_a_refused_create_is_a_worded_error():
    b, api = backend()
    api.create_container = lambda *a, **k: (_ for _ in ()).throw(ApiError(403, "request denied by sockguard policy"))
    with pytest.raises(SandboxError, match="could not be started"):
        b.connect("alice", "conv1", Tier.RUN_CODE)


def test_a_failed_start_leaves_no_stopped_container_for_the_next_connect():
    b, api = backend()
    real_start = api.start
    api.start = lambda cid: (_ for _ in ()).throw(ApiError(504, "upstream request timed out"))
    with pytest.raises(SandboxError, match="could not be started"):
        b.connect("alice", "conv1", Tier.RUN_CODE)
    assert not api.containers_by_name
    api.start = real_start
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    assert api.containers_by_name["alpha-sbx-" + key_for("alice", "conv1")]["State"]["Running"] is True
    assert h.ref == api.called("start")[-1][1][0]


def test_destroy_removes_the_container():
    b, api = backend()
    b.connect("alice", "conv1", Tier.RUN_CODE)
    assert b.destroy("alice", "conv1") == 1
    assert api.called("remove_container")[0][2]["force"] is True
    assert not api.containers_by_name
    assert b.destroy("alice", "conv1") == 0


def test_a_service_restart_keeps_every_running_sandbox_and_its_workspace():
    """A restarted service finds the same container by name, so the conversation's files are still there."""
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    b.connect("bob", "conv2", Tier.RUN_CODE)
    fresh, _ = backend(api)
    assert fresh.adopt() == (2, 0)
    assert len(api.containers_by_name) == 2 and not api.called("remove_container")
    assert fresh.connect("alice", "conv1", Tier.RUN_CODE).ref == h.ref
    assert api.called("containers")[0][2]["filters"] == {"label": ["org.aipotluck.sandbox=1"]}


def test_after_a_restart_a_kept_sandbox_is_swept_once_unused_past_the_limit():
    b, api = backend()
    b.connect("alice", "conv1", Tier.RUN_CODE)  # created at 1000 in the fake: long past any limit by wall time
    fresh, _ = backend(api)
    clock = [50_000.0]
    fresh._clock = lambda: clock[0]
    fresh.adopt()
    assert fresh.sweep(300) == []
    clock[0] += 301
    assert fresh.sweep(300) == [key_for("alice", "conv1")]


def test_a_restart_removes_stopped_sandboxes_and_old_networks():
    """A stopped sandbox (a daemon or host restart) has lost its tmpfs workspace, so nothing is worth keeping."""
    b, api = backend()
    b.connect("alice", "conv1", Tier.RUN_CODE)
    b.connect("bob", "conv2", Tier.RUN_CODE)
    api.containers_by_name["alpha-sbx-" + key_for("bob", "conv2")]["State"] = {"Running": False}
    api.networks_by_name["alpha-sbx-orphan"] = {"Name": "alpha-sbx-orphan"}
    fresh, _ = backend(api)
    assert fresh.adopt() == (1, 1)
    assert list(api.containers_by_name) == ["alpha-sbx-" + key_for("alice", "conv1")]
    assert not api.networks_by_name


def test_sweep_removes_only_sandboxes_unused_past_the_limit():
    b, api = backend()
    clock = [10_000.0]
    b._clock = lambda: clock[0]
    b.connect("alice", "old", Tier.RUN_CODE)
    clock[0] += 500
    b.connect("alice", "new", Tier.RUN_CODE)
    assert b.sweep(300) == [key_for("alice", "old")]
    assert b.sweep(300) == []


def test_pause_keeps_the_sandbox():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    b.pause(h)
    assert not api.called("remove_container")


def test_every_command_runs_with_only_the_fixed_environment():
    """`env -i` and then `sandbox_env`'s names, and nothing else: an image's own ENV lines and the service's own
    environment never reach the code."""
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    b.exec(h, ["true"], 5)
    cmd = list(api.execs.values())[-1]["cmd"]
    fixed = [f"{k}={v}" for k, v in sandbox_env("/home/user").items()]
    assert cmd[:2 + len(fixed)] == ["env", "-i", *fixed]
    assert not any("=" in a for a in cmd[2 + len(fixed):3 + len(fixed)]), "no name past the fixed set"
    created = api.called("create_container")[-1][2]
    assert created["environment"] == fixed


def test_exec_runs_as_the_sandbox_user_under_a_timeout_and_reports_the_exit():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    api.exec_answer = lambda argv: (b"hi\n", b"warn\n", 3)
    r = b.exec(h, ["python3", "-c", "print('hi')"], 20)
    assert (r.stdout, r.stderr, r.code, r.timed_out) == ("hi\n", "warn\n", 3, False)
    last = api.execs[f"e{len(api.execs) - 1}"]
    t = last["cmd"].index("timeout")
    assert last["cmd"][:2] == ["env", "-i"] and "HOME=/home/user" in last["cmd"][:t]
    assert last["cmd"][t:t + 4] == ["timeout", "-s", "KILL", "20"]
    assert last["cmd"][-1] == "python3 -c 'print('\"'\"'hi'\"'\"')'"
    assert last["user"] == "1000:1000" and last["workdir"] == WORK


def test_exec_past_its_timeout_reads_as_timed_out(monkeypatch):
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    api.exec_answer = lambda argv: (b"", b"", 137)
    t = iter([0.0, 5.0])
    monkeypatch.setattr("sandbox_docker.time.monotonic", lambda: next(t))
    r = b.exec(h, ["sleep", "60"], 5)
    assert r.timed_out and r.code is None


def test_a_command_that_prints_endlessly_is_stopped_at_the_limit_with_the_service_s_memory_flat():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    given = 0

    def endless():
        nonlocal given
        # Ends at 64 MB, so a backend that reads it all fails here rather than taking the machine down.
        while given < 64_000_000:
            given += 32_768
            yield b"y\n" * 16_384
    api.exec_answer = lambda argv: (endless(), b"", 0)
    exec_create, let_go_at_kill = api.exec_create, []

    def watched(*a, **kw):
        if any("kill -s KILL" in x for x in a[1]):
            let_go_at_kill.append(bool(api.stream.let_go))
        return exec_create(*a, **kw)
    api.exec_create = watched
    tracemalloc.start()
    try:
        r = b.exec(h, ["yes"], 120)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert r.cut and not r.timed_out and r.code is None
    assert r.stdout.startswith("y\ny\n") and len(r.stdout) == OUTPUT_MAX_BYTES
    assert given < OUTPUT_MAX_BYTES + 100_000 and peak < 5 * OUTPUT_MAX_BYTES
    # The command's own process group is killed, by the id its wrapper printed.
    assert api.execs[f"e{len(api.execs) - 1}"]["cmd"][-3:] == ['kill -s KILL -- "-$1"', "_", "4242"]
    # The connection is let go first: while it is open, Docker reports no later command as ended, the kill included.
    assert let_go_at_kill == [True]


def test_an_exec_docker_could_not_start_reports_docker_s_own_words_and_code():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    said = b"OCI runtime exec failed: exec failed: unable to start container process\n"
    api.exec_start = lambda eid, stream=False, demux=False: Frames([(said, None)])
    api.exec_inspect = lambda eid: {"ExitCode": 126}
    r = b.exec(h, ["true"], 5)
    assert (r.stdout, r.code, r.cut) == (said.decode(), 126, False)


def test_a_file_read_up_to_its_own_limit_is_not_stopped_by_the_output_limit():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    data = b"z" * 4_000_001
    api.exec_answer = lambda argv: ((f"{WORK}/big\n".encode() if "realpath" in argv[-1] else base64.b64encode(data)), b"", 0)
    assert b.read(h, "big", len(data)) == data


def test_a_listing_past_its_limit_drops_the_record_the_limit_cut(monkeypatch):
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    monkeypatch.setattr("sandbox_docker._LIST_MAX_BYTES", 11)
    api.exec_answer = lambda argv: (b"a.csv\t10\x1eb\t12345\x1e", b"", 0)
    assert b.list(h, 10) == [("a.csv", 10)]


def test_read_and_write_go_through_exec_and_stay_inside_the_workspace():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    written: list[bytes] = []

    def answer(argv):
        script = argv[-1] if "timeout" in argv else ""
        if script.startswith("realpath"):
            target = script.split(" -- ")[-1].strip("'")
            return target.encode() + b"\n", b"", 0
        if "base64 -d" in script:
            written.append(base64.b64decode(script.split()[-2].strip("'")))
            return b"", b"", 0
        if "head -c" in script:
            return base64.b64encode(b"".join(written)[:int(script.split()[-1])]), b"", 0
        return b"", b"", 0
    api.exec_answer = answer
    data = b"x" * (48 * 1024 + 10)
    b.write(h, "out/data.csv", data)
    assert b"".join(written) == data and len(written) == 2  # chunked under the proxy's exec body cap
    assert b.read(h, "out/data.csv", 5) == b"xxxxx"
    with pytest.raises(SandboxError, match="outside"):
        b.read(h, "../../etc/passwd", 10)
    with pytest.raises(SandboxError, match="outside"):
        b.write(h, "/etc/passwd", b"")


def test_a_link_resolving_outside_the_workspace_is_refused():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    api.exec_answer = lambda argv: (b"/etc/passwd\n", b"", 0)
    with pytest.raises(SandboxError, match="outside"):
        b.read(h, "link", 10)


def test_list_parses_find_output():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    api.exec_answer = lambda argv: (b"b.txt\t3\x1ea.csv\t10\x1e.stdin\t1\x1e", b"", 0)
    assert b.list(h, 10) == [("a.csv", 10), ("b.txt", 3)]


def test_a_large_write_lands_whole_in_exec_bodies_the_proxy_accepts():
    """An attachment of a few hundred kilobytes is written in chunks each of whose exec bodies sockguard takes."""
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    written: list[bytes] = []

    def answer(argv):
        script = argv[-1] if "timeout" in argv else ""
        if script.startswith("realpath"):
            return script.split(" -- ")[-1].strip("'").encode() + b"\n", b"", 0
        if "base64 -d" in script:
            written.append(base64.b64decode(script.split()[-2].strip("'")))
        return b"", b"", 0
    api.exec_answer = answer
    data = bytes(range(256)) * 800  # 204,800 bytes
    b.write(h, "attachments/orders.csv", data)
    assert b"".join(written) == data


def test_a_write_that_fails_part_way_leaves_no_part_written_file():
    b, api = backend()
    h = b.connect("alice", "conv1", Tier.RUN_CODE)
    scripts: list[str] = []

    def answer(argv):
        script = argv[-1] if "timeout" in argv else ""
        scripts.append(script)
        if script.startswith("realpath"):
            return script.split(" -- ")[-1].strip("'").encode() + b"\n", b"", 0
        if "base64 -d" in script and sum("base64 -d" in s for s in scripts) == 2:
            return b"", b"disk full", 1
        return b"", b"", 0
    api.exec_answer = answer
    with pytest.raises(SandboxError, match="could not be written"):
        b.write(h, "attachments/orders.csv", b"x" * 100_000)
    assert scripts[-1].startswith("rm -f -- ") and scripts[-1].endswith("attachments/orders.csv")


# -- how many run at once -------------------------------------------------------------------------------------------


def clocked(**cfg):
    b, api = backend(**cfg)
    now = [10_000.0]
    b._clock = lambda: now[0]
    return b, api, now


def running(api) -> int:
    return sum(1 for i in api.containers_by_name.values() if i["State"].get("Running"))


def test_one_account_never_has_more_sandboxes_than_its_cap_and_loses_its_longest_unused():
    b, api, now = clocked(max_per_account=3)
    b.connect("bob", "his", Tier.RUN_CODE)
    for i in range(10):
        now[0] += JUST_USED_SECS
        b.connect("alice", f"conv{i}", Tier.RUN_CODE)
        assert running(api) <= 4
        if i == 2:  # used again, so conv1 is now the longest unused
            now[0] += 1
            b.connect("alice", "conv0", Tier.RUN_CODE)
        if i == 3:
            assert b.find("alice", "conv1", Tier.RUN_CODE) is None
            assert b.find("alice", "conv0", Tier.RUN_CODE) is not None
    assert running(api) == 4
    assert b.find("bob", "his", Tier.RUN_CODE) is not None, "another account's sandbox is left alone"


def test_sandboxes_asked_for_at_the_same_moment_hold_the_cap_too():
    b, api = backend(max_per_account=2, max_total=0)

    def ask(i):
        with contextlib.suppress(SandboxAccountLimit):
            b.connect("alice", f"conv{i}", Tier.RUN_CODE)
    with ThreadPoolExecutor(12) as pool:
        list(pool.map(ask, range(12)))
    assert running(api) == 2


def test_a_sandbox_just_handed_out_is_not_taken_though_the_others_are_all_busy():
    b, api, now = clocked(max_per_account=2)
    busy = b.connect("alice", "busy", Tier.RUN_CODE)
    b._running[busy.key] += 1
    b.connect("alice", "back", Tier.RUN_CODE)
    now[0] += 60
    b.connect("alice", "back", Tier.RUN_CODE)  # its command has not started
    with pytest.raises(SandboxAccountLimit):
        b.connect("alice", "new", Tier.RUN_CODE)
    assert b.find("alice", "back", Tier.RUN_CODE) is not None


def test_a_sandbox_with_a_command_running_is_not_taken_and_the_person_is_told_why():
    b, api, now = clocked(max_per_account=1)
    h = b.connect("alice", "busy", Tier.RUN_CODE)
    started, finish = threading.Event(), threading.Event()

    def slow(argv):
        started.set()
        finish.wait(10)
        return b"", b"", 0
    api.exec_answer = slow
    with ThreadPoolExecutor(1) as pool:
        job = pool.submit(b.exec, h, ["sleep", "60"], 60)
        assert started.wait(10)
        with pytest.raises(SandboxAccountLimit, match="already has 1 code sandboxes in use"):
            b.connect("alice", "second", Tier.RUN_CODE)
        finish.set()
        job.result()
    now[0] += JUST_USED_SECS
    b.connect("alice", "second", Tier.RUN_CODE)
    assert running(api) == 1


def test_the_total_cap_holds_across_accounts_until_one_has_sat_unused_and_says_why():
    b, api, now = clocked(max_total=3)
    for who in ("ann", "ben", "cat"):
        now[0] += 1
        b.connect(who, "c", Tier.RUN_CODE)
    with pytest.raises(SandboxBusy, match=r"This server already has 3 code sandboxes in use.*unused for 15 minutes"):
        b.connect("dan", "c", Tier.RUN_CODE)
    assert running(api) == 3
    b.connect("ann", "c", Tier.RUN_CODE)  # one that exists is still reached
    now[0] += SPARE_AFTER_SECS - 1  # ben's is now exactly that long unused, ann's was used since
    b.connect("dan", "c", Tier.RUN_CODE)
    assert running(api) == 3
    assert b.find("ben", "c", Tier.RUN_CODE) is None and b.find("ann", "c", Tier.RUN_CODE) is not None


def test_a_conversation_back_while_its_sandbox_is_removed_gets_a_new_one():
    b, api, now = clocked(max_per_account=2)
    for c in ("one", "other"):
        b.connect("alice", c, Tier.RUN_CODE)
        now[0] += JUST_USED_SECS
    remove, back = api.remove_container, []
    with ThreadPoolExecutor(1) as pool:
        def slow(*a, **kw):
            if not back:
                back.append(pool.submit(b.connect, "alice", "one", Tier.RUN_CODE))
                with contextlib.suppress(TimeoutError):  # it has to wait for this removal
                    back[0].result(0.5)
            return remove(*a, **kw)
        api.remove_container = slow
        b.connect("alice", "two", Tier.RUN_CODE)
        h = back[0].result(10)
    assert "alpha-sbx-" + h.key in api.containers_by_name, "it was handed the sandbox being removed"
    assert running(api) == 2


def test_a_cap_of_zero_is_no_cap():
    b, api = backend(max_per_account=0, max_total=0)
    for i in range(15):
        b.connect("alice", f"conv{i}", Tier.RUN_CODE)
    assert running(api) == 15


# -- gVisor and the public stack -----------------------------------------------------------------------------------


def test_with_gvisor_on_every_sandbox_is_created_under_runsc():
    b, api = backend(runtime="runsc")
    api.runtimes.add("runsc")
    b.connect("p", "c", Tier.RUN_CODE)
    (_, _, k), = api.called("create_container")
    assert k["host_config"]["Runtime"] == "runsc"


def test_without_a_runtime_the_create_names_none_and_docker_uses_its_default():
    b, api = backend()
    b.connect("p", "c", Tier.RUN_CODE)
    (_, _, k), = api.called("create_container")
    assert "Runtime" not in k["host_config"]
    b.check_runtime()  # nothing to check
    assert len(api.called("create_container")) == 1


def test_a_runtime_other_than_gvisor_is_refused_in_config():
    with pytest.raises(ValueError, match="runsc"):
        DockerConfig(docker_host="tcp://sockguard:2375", image=IMAGE, runtime="kata")


def test_the_start_check_runs_one_container_under_gvisor_and_leaves_none_behind():
    b, api = backend(runtime="runsc")
    api.runtimes.add("runsc")
    b.check_runtime()
    (_, _, k), = api.called("create_container")
    assert k["host_config"]["Runtime"] == "runsc"
    assert len(api.called("start")) == 1
    assert api.containers_by_name == {}


def test_with_gvisor_on_and_runsc_missing_the_start_check_names_the_fix():
    b, api = backend(runtime="runsc")
    with pytest.raises(RuntimeError, match="no runtime named runsc") as e:
        b.check_runtime()
    assert "runsc install" in str(e.value)
    assert api.containers_by_name == {}


def test_a_proxy_that_refuses_the_runtime_names_its_policy_file():
    b, api = backend(runtime="runsc")

    def refuse(image, **k):
        raise ApiError(403, 'container create denied: runtime "runsc" is not allowlisted')

    api.create_container = refuse
    with pytest.raises(RuntimeError, match=r"sockguard\.yaml"):
        b.check_runtime()


@pytest.mark.parametrize(("env", "why"), [
    ({"AUTOMATIC_LOGIN": "false"}, "guest chat"),
    ({"ALPHA_OPEN_SIGNUP": "true"}, "password sign-up"),
    ({"AGENT_SANDBOX_SIGN_IN_ROUTES": "email-code "}, "mailer"),
    ({"AGENT_SANDBOX_SIGN_IN_ROUTES": "google github"}, "Google"),
    ({"AGENT_SANDBOX_SIGN_IN_ROUTES": "hugging-face"}, "Hugging Face"),
])
def test_a_stack_strangers_can_use_is_public_and_says_why(env, why):
    reasons = public_reasons(env)
    assert any(why in r for r in reasons)
    refusal = public_refusal(reasons)
    assert "AGENT_SANDBOX_RUNTIME=runsc" in refusal


def test_a_private_stack_is_not_public():
    assert public_reasons({}) == []
    assert public_reasons({"AUTOMATIC_LOGIN": "true", "ALPHA_OPEN_SIGNUP": "", "AGENT_SANDBOX_SIGN_IN_ROUTES": ""}) == []
