"""A conversation's way out of its sandbox: an iron-proxy (ironsh/iron-proxy, Apache-2.0) of its own.

The docker backend gives each agent-tier conversation an internal network with no route out. When the conversation
may reach hosts, the backend starts one iron-proxy container for it, joined to that network as `egress` and to the
operator's outbound network. It is the network's only way out, so the code's traffic goes through it or nowhere.

- Deny by default: a host not on the conversation's list gets a 403, and the proxy logs the refusal as JSON.
- Credentials are added at the proxy, on requests that arrived inside TLS, so the code, its environment and the
  headers it sends never hold a key. The proxy terminates TLS with a CA it generates at start; the sandbox trusts
  that CA and nothing else, since every TLS connection it makes ends at the proxy.
- One proxy per conversation, on that conversation's network alone, so two conversations' lists never mix. iron-proxy's
  multi-tenant mode would serve many conversations from one process, but it wants a Bearer proxy credential that the
  standard `HTTPS_PROXY=http://user:pass@...` form never sends.

This module builds the proxy's config and container; `sandbox_docker.py` runs them.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field

# The proxy's alias on the conversation's network, and its CONNECT and absolute-form HTTP listener.
EGRESS_HOST = "egress"
EGRESS_PORT = 8080
# Where the sandbox keeps the proxy's CA certificate: in its home, outside the workspace the person sees.
CA_FILE = ".egress-ca.pem"
# The proxy's user: nobody. The sandbox socket proxy refuses an exec as root, and the proxy needs no privilege.
PROXY_USER = "65534:65534"

# Never dialled, whatever a name resolves to: loopback, link-local (cloud metadata) and the private ranges, where the
# stack's own services live. An operator with an internal host the code may reach narrows this list.
DEFAULT_DENY_CIDRS: tuple[str, ...] = (
    "127.0.0.0/8", "::1/128", "169.254.0.0/16", "fe80::/10", "fd00:ec2::254/128", "fd20:ce::254/128",
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7", "0.0.0.0/8",
)


@dataclass(frozen=True)
class Credential:
    """A secret the proxy adds to requests for one host, as `header: formatter(value)`."""

    host: str
    value: str
    header: str = "Authorization"
    formatter: str = "Bearer {{ .Value }}"


@dataclass(frozen=True)
class EgressPolicy:
    """The hosts one conversation's code may reach (globs such as `*.googleapis.com` allowed), and the credentials
    the proxy adds for them. No hosts: no proxy, and the sandbox keeps no route out."""

    hosts: tuple[str, ...] = ()
    credentials: tuple[Credential, ...] = field(default_factory=tuple)

    def __post_init__(self) -> None:
        for c in self.credentials:
            if not any(_covers(h, c.host) for h in self.hosts):
                raise ValueError(f"a credential for {c.host} needs that host on the allowlist")


# (principal, conversation) -> that conversation's policy.
PolicyFor = Callable[[str, str], EgressPolicy]


def _covers(pattern: str, host: str) -> bool:
    return pattern == host or (pattern.startswith("*.") and host.endswith(pattern[1:]))


def secret_env(i: int) -> str:
    return f"EGRESS_SECRET_{i}"


def proxy_config(policy: EgressPolicy, *, deny_cidrs: tuple[str, ...] = DEFAULT_DENY_CIDRS) -> str:
    """iron-proxy's config for one conversation. JSON, which its YAML loader reads as it is. Secrets are named by
    the environment variable that holds each, never written here."""
    secrets = [{
        "source": {"type": "env", "var": secret_env(i)},
        "inject": {"header": c.header, "formatter": c.formatter},
        # Inside TLS only: a plain-HTTP request to the same host keeps no credential.
        "rules": [{"host": c.host, "require_tls": True}],
    } for i, c in enumerate(policy.credentials)]
    transforms: list[dict] = [{"name": "allowlist", "config": {"domains": list(policy.hosts)}}]
    if secrets:
        transforms.append({"name": "secrets", "config": {"secrets": secrets}})
    return json.dumps({
        # Clients find it through HTTPS_PROXY; it serves no DNS.
        "dns": {"enabled": False},
        "proxy": {
            "tunnel_listen": f":{EGRESS_PORT}",
            # Its interception listeners, unused here, kept off privileged ports and the sandbox's network.
            "http_listen": "127.0.0.1:8081",
            "https_listen": "127.0.0.1:8443",
            "upstream_deny_cidrs": list(deny_cidrs),
        },
        "tls": {"mode": "mitm", "ca_cert": "/tmp/ca.crt", "ca_key": "/tmp/ca.key"},  # noqa: S108 — the proxy's tmpfs
        "metrics": {"listen": "127.0.0.1:9090"},
        "transforms": transforms,
        "log": {"level": "info"},
    }, separators=(",", ":"))


# The proxy container's PID 1: a CA of its own, the config from the environment, then the proxy. An upstream CA the
# operator names (an internal certificate authority) is added to the system roots the proxy verifies upstreams with.
PROXY_START = (
    'set -e; cd /tmp; iron-proxy generate-ca -outdir /tmp -name "Alpha sandbox egress" -expiry-hours 720 >/dev/null; '
    'printf %s "$EGRESS_CONFIG" > /tmp/iron.json; '
    'if [ -n "$EGRESS_UPSTREAM_CA" ]; then cat /etc/ssl/certs/ca-certificates.crt > /tmp/roots.pem; '
    'printf "%s\\n" "$EGRESS_UPSTREAM_CA" >> /tmp/roots.pem; export SSL_CERT_FILE=/tmp/roots.pem; fi; '
    'unset EGRESS_CONFIG EGRESS_UPSTREAM_CA; exec iron-proxy -config /tmp/iron.json'
)


def proxy_env(policy: EgressPolicy, *, deny_cidrs: tuple[str, ...] = DEFAULT_DENY_CIDRS,
              upstream_ca: str = "") -> list[str]:
    env = [f"EGRESS_CONFIG={proxy_config(policy, deny_cidrs=deny_cidrs)}"]
    env += [f"{secret_env(i)}={c.value}" for i, c in enumerate(policy.credentials)]
    if upstream_ca:
        env.append(f"EGRESS_UPSTREAM_CA={upstream_ca}")
    return env


def sandbox_proxy_env(home: str, no_proxy: str) -> dict[str, str]:
    """What the code's environment adds when its conversation has a proxy: the proxy for every scheme, in the
    spellings tools read (curl reads only the lowercase `http_proxy`), and the proxy's CA as the only trust root."""
    url = f"http://{EGRESS_HOST}:{EGRESS_PORT}"
    ca = f"{home}/{CA_FILE}"
    env = {}
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env[name] = env[name.lower()] = url
    env["NODE_USE_ENV_PROXY"] = "1"  # Node's own fetch reads the proxy variables only with this set
    if no_proxy:
        env["NO_PROXY"] = env["no_proxy"] = no_proxy
    for name in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO",
                 "PIP_CERT"):
        env[name] = ca
    return env
