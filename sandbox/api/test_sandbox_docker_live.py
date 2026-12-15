"""The docker sandbox backend and the socket proxy it goes through, live.

Skipped unless DOCKER_HOST names a socket proxy and SANDBOX_CONTRACT_IMAGE a digest-pinned image with python3:
.github/selfhost-socket-proxy-smoke.sh runs it against the pinned sockguard from selfhost/compose.yaml, with
selfhost/sockguard.yaml as its policy. The refusals are asked of the proxy with the same client the backend uses,
so a 403 here is the proxy's answer to the backend's own kind of request."""

from __future__ import annotations

import contextlib
import itertools
import os
import re
import time
import uuid

import pytest
from sandbox_backend import Tier

HOST = os.environ.get("DOCKER_HOST", "")
IMAGE = os.environ.get("SANDBOX_CONTRACT_IMAGE", "")

pytestmark = pytest.mark.skipif(not (HOST.startswith("tcp://") and IMAGE),
                                reason="DOCKER_HOST (the proxy) and SANDBOX_CONTRACT_IMAGE name what to test")


@pytest.fixture
def backend():
    from sandbox_docker import DockerBackend, DockerConfig

    b = DockerBackend(DockerConfig(docker_host=HOST, image=IMAGE))
    run = uuid.uuid4().hex[:8]
    made = []

    def connect(conversation: str, tier: Tier):
        h = b.connect(f"live-{run}", conversation, tier)
        made.append(h)
        return h
    yield b, connect
    for h in made:
        b.kill(h)


def _refused(call) -> None:
    import docker

    with pytest.raises(docker.errors.APIError) as e:
        call()
    assert e.value.status_code == 403, e.value
    assert "sockguard" in str(e.value), e.value
    print(f"PASS refused with 403: {e.value.explanation}")


def test_the_proxy_refuses_a_privileged_create_with_403(backend):
    b, _ = backend
    _refused(lambda: b._api.create_container(IMAGE, entrypoint=["true"], host_config={
        "Privileged": True, "SecurityOpt": ["no-new-privileges:true"]}))


def test_the_proxy_refuses_a_host_root_bind_with_403(backend):
    b, _ = backend
    _refused(lambda: b._api.create_container(IMAGE, entrypoint=["true"], host_config={
        "Binds": ["/:/host"], "SecurityOpt": ["no-new-privileges:true"]}))


def test_the_proxy_refuses_an_exec_as_root_with_403(backend):
    b, connect = backend
    h = connect("root-exec", Tier.RUN_CODE)
    _refused(lambda: b._api.exec_create(h.ref, ["id"], user="root"))


def test_a_sandbox_runs_unprivileged_on_a_read_only_root(backend):
    b, connect = backend
    h = connect("hardening", Tier.RUN_CODE)
    r = b.exec(h, ["sh", "-c", "id -u; grep -E '^(CapEff|NoNewPrivs)' /proc/self/status; "
                               "touch /etc/planted 2>/dev/null && echo ROOT-WRITABLE || echo ROOT-READ-ONLY"], 15)
    assert r.code == 0, r
    print(r.stdout)
    lines = r.stdout.split()
    assert lines[0] == "1000"
    assert re.search(r"CapEff:\s+0+\n", r.stdout), r.stdout  # no capability at all
    assert re.search(r"NoNewPrivs:\s+1\n", r.stdout), r.stdout
    assert "ROOT-READ-ONLY" in r.stdout


def test_a_command_that_prints_endlessly_is_stopped_and_gone_while_an_earlier_job_stays(backend):
    from sandbox_docker import OUTPUT_MAX_BYTES

    b, connect = backend
    h = connect("endless", Tier.RUN_CODE)
    b.exec(h, ["bash", "-c", "sleep 300 > /dev/null 2>&1 &"], 10)
    r = b.exec(h, ["bash", "-c", "yes & yes"], 60)
    assert r.cut and not r.timed_out and r.ms < 30_000, (r.cut, r.timed_out, r.ms)
    assert len(r.stdout) <= OUTPUT_MAX_BYTES
    names = b.exec(h, ["sh", "-c", "cat /proc/[0-9]*/comm"], 10).stdout.split()
    assert "yes" not in names and "sleep" in names, names
    print(f"PASS stopped after {r.ms} ms")


def test_an_account_past_its_cap_loses_its_longest_unused_sandbox(backend):
    from sandbox_docker import DockerBackend, DockerConfig

    b = DockerBackend(DockerConfig(docker_host=HOST, image=IMAGE, max_per_account=2, max_total=0))
    who = f"cap-{uuid.uuid4().hex[:8]}"
    ahead = itertools.count(0, 60)  # a minute passes between any two looks at the clock
    b._clock = lambda: time.time() + next(ahead)
    try:
        for c in ("one", "two", "three"):
            b.connect(who, c, Tier.RUN_CODE)
        assert [b.find(who, c, Tier.RUN_CODE) is not None for c in ("one", "two", "three")] == [False, True, True]
        print("PASS two of three sandboxes left running")
    finally:
        for c in ("one", "two", "three"):
            with contextlib.suppress(Exception):
                b.destroy(who, c)
