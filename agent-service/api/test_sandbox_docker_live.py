"""The docker sandbox backend and the socket proxy it goes through, live.

Skipped unless DOCKER_HOST names a socket proxy and SANDBOX_CONTRACT_IMAGE a digest-pinned image with python3:
.github/selfhost-socket-proxy-smoke.sh runs it against the pinned sockguard from selfhost/compose.yaml, with
selfhost/sockguard.yaml as its policy. The refusals are asked of the proxy with the same client the backend uses,
so a 403 here is the proxy's answer to the backend's own kind of request."""

from __future__ import annotations

import os
import re
import uuid

import pytest
from sandbox_backend import Tier

HOST = os.environ.get("DOCKER_HOST", "")
IMAGE = os.environ.get("SANDBOX_CONTRACT_IMAGE", "")
GATEWAY = os.environ.get("SANDBOX_CONTRACT_GATEWAY", "")

pytestmark = pytest.mark.skipif(not (HOST.startswith("tcp://") and IMAGE),
                                reason="DOCKER_HOST (the proxy) and SANDBOX_CONTRACT_IMAGE name what to test")


@pytest.fixture
def backend():
    from sandbox_docker import DockerBackend, DockerConfig

    b = DockerBackend(DockerConfig(docker_host=HOST, image=IMAGE, gateway_host="gateway" if GATEWAY else "",
                                   gateway_container=GATEWAY))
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


@pytest.mark.skipif(not GATEWAY, reason="SANDBOX_CONTRACT_GATEWAY names the gateway container")
def test_an_agent_sandbox_reaches_the_gateway_by_name_and_nothing_outside(backend):
    b, connect = backend
    h = connect("agent-net", Tier.AGENT)
    code = (
        "import socket, urllib.request as u\n"
        "print('GATEWAY', socket.gethostbyname('gateway'))\n"
        "try:\n"
        "    u.urlopen('http://1.1.1.1/', timeout=3); print('REACHED web')\n"
        "except Exception:\n"
        "    print('BLOCKED web')\n"
    )
    r = b.exec(h, ["python3", "-"], 20, stdin=code)
    print(r.stdout, r.stderr)
    assert "GATEWAY " in r.stdout and "BLOCKED web" in r.stdout and "REACHED" not in r.stdout, r


# -- egress through each conversation's own proxy (sandbox_egress.py) ---------------------------------------------
# The smoke script starts an HTTPS echo server answering as allowed.example.test and other.example.test on an
# outbound network, signed by a CA of its own, and names the proxy image, that network and the CA here. The echo
# answers with the request headers it received, so a test sees what reached the upstream.

EGRESS_IMAGE = os.environ.get("EGRESS_PROXY_IMAGE", "")
EGRESS_NETWORK = os.environ.get("EGRESS_NETWORK", "")
EGRESS_CA_FILE = os.environ.get("EGRESS_UPSTREAM_CA_FILE", "")
# The daemon itself, for reading a proxy's log: the socket proxy refuses log reads.
EGRESS_LOG_HOST = os.environ.get("EGRESS_LOG_DOCKER_HOST", "")
egress_only = pytest.mark.skipif(not (EGRESS_IMAGE and EGRESS_NETWORK and EGRESS_CA_FILE and GATEWAY),
                                 reason="EGRESS_PROXY_IMAGE, EGRESS_NETWORK and EGRESS_UPSTREAM_CA_FILE name the setup")

# Run in a sandbox: fetch each URL given and print one line per URL, the echoed headers or the refusal.
_FETCH = (
    "import json, sys, urllib.request as u\n"
    "for url in sys.argv[1:]:\n"
    "    try:\n"
    "        with u.urlopen(url, timeout=15) as r:\n"
    "            print('OK', url, json.dumps(json.loads(r.read())))\n"
    "    except Exception as e:\n"
    "        print('REFUSED', url, type(e).__name__, str(e)[:200])\n"
)


@pytest.fixture
def egress():
    from sandbox_docker import DockerBackend, DockerConfig
    from sandbox_egress import Credential, EgressPolicy

    run = uuid.uuid4().hex[:8]
    secret = f"live-secret-{run}"
    policies = {
        "a": EgressPolicy(hosts=("allowed.example.test",),
                          credentials=(Credential(host="allowed.example.test", value=secret),)),
        "b": EgressPolicy(hosts=("other.example.test",)),
    }
    with open(EGRESS_CA_FILE) as f:
        ca = f.read()
    b = DockerBackend(DockerConfig(docker_host=HOST, image=IMAGE, gateway_host="gateway", gateway_container=GATEWAY,
                                   egress_image=EGRESS_IMAGE, egress_network=EGRESS_NETWORK, egress_upstream_ca=ca,
                                   # The echo server sits on a private Docker address; the cloud metadata range and
                                   # loopback stay refused.
                                   egress_deny_cidrs=("127.0.0.0/8", "169.254.0.0/16")),
                      egress_policy=lambda _p, conv: policies[conv.rsplit("-", 1)[-1]])
    made = []

    def connect(conv: str):
        h = b.connect(f"egress-{run}", f"conv-{conv}", Tier.AGENT)
        made.append(h)
        return h
    yield b, connect, secret
    for h in made:
        b.kill(h)


def _fetch(b, h, *urls: str) -> dict[str, str]:
    r = b.exec(h, ["python3", "-", *urls], 60, stdin=_FETCH)
    print(r.stdout, r.stderr)
    assert r.code == 0, r
    return {line.split(" ", 2)[1]: line for line in r.stdout.splitlines() if line.split(" ", 1)[0] in ("OK", "REFUSED")}


@egress_only
def test_an_allowed_host_answers_through_the_proxy_and_an_unlisted_one_is_refused_and_logged(egress):
    import docker

    b, connect, _ = egress
    h = connect("a")
    got = _fetch(b, h, "https://allowed.example.test/", "https://other.example.test/")
    assert got["https://allowed.example.test/"].startswith("OK "), got
    assert got["https://other.example.test/"].startswith("REFUSED "), got
    # The refusal is in the conversation's proxy log, naming the host.
    from sandbox_docker import _egress_name

    log = docker.APIClient(base_url=EGRESS_LOG_HOST).logs(_egress_name(h.key)).decode()
    refusals = [ln for ln in log.splitlines() if "other.example.test" in ln and ("403" in ln or "deny" in ln.lower())]
    print("\n".join(refusals))
    assert refusals, log[-2000:]


@egress_only
def test_the_code_never_sees_the_credential_while_the_upstream_receives_it(egress):
    import json

    b, connect, secret = egress
    h = connect("a")
    got = _fetch(b, h, "https://allowed.example.test/")
    line = got["https://allowed.example.test/"]
    assert line.startswith("OK "), got
    received = json.loads(line.split(" ", 2)[2])
    assert received.get("authorization") == f"Bearer {secret}", received  # the upstream call authenticated
    r = b.exec(h, ["sh", "-c", "env; cat /proc/self/environ | tr '\\0' '\\n'; ls -a ~"], 15)
    assert r.code == 0 and "HTTPS_PROXY=http://egress:8080" in r.stdout, r
    assert secret not in r.stdout and secret not in r.stderr, "the credential reached the sandbox"
    # A plain-HTTP request to the same host gets no credential: it would cross the network in clear.
    plain = _fetch(b, h, "http://allowed.example.test/")["http://allowed.example.test/"]
    assert plain.startswith("OK ") and "authorization" not in json.loads(plain.split(" ", 2)[2]), plain


@egress_only
def test_two_conversations_reach_only_their_own_hosts_and_not_each_others_proxy(egress):
    b, connect, _ = egress
    ha, hb = connect("a"), connect("b")
    a = _fetch(b, ha, "https://allowed.example.test/", "https://other.example.test/")
    bb = _fetch(b, hb, "https://allowed.example.test/", "https://other.example.test/")
    assert a["https://allowed.example.test/"].startswith("OK ") and a["https://other.example.test/"].startswith("REFUSED")
    assert bb["https://other.example.test/"].startswith("OK ") and bb["https://allowed.example.test/"].startswith("REFUSED")
    # Conversation a's sandbox cannot even name b's proxy: it sits on b's network alone.
    from sandbox_docker import _egress_name

    probe = (f"import socket\ntry:\n    socket.create_connection(('{_egress_name(hb.key)}', 8080), 3); print('REACHED')\n"
             "except Exception as e:\n    print('UNREACHABLE', type(e).__name__)\n")
    r = b.exec(ha, ["python3", "-"], 20, stdin=probe)
    print(r.stdout, r.stderr)
    assert "UNREACHABLE" in r.stdout and "REACHED" not in r.stdout.replace("UNREACHABLE", ""), r
