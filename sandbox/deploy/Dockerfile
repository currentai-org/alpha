# Public AI sandbox service: chat's code sandbox behind an MCP endpoint. See deploy/README.md.
FROM python:3.14-slim@sha256:03d49e06b761277805c529646a538515c22d7b1e2240fc62b704b0e027a2ae2e AS seccomp
# The sandbox's syscall filter, compiled once here so the runtime image carries only the BPF it loads.
# deploy/seccomp/gen.c says what it denies and why.
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/seccomp/gen.c /tmp/gen.c
RUN gcc -O2 -Wall -Werror -o /tmp/gen /tmp/gen.c -lseccomp && /tmp/gen /tmp/seccomp.bpf

FROM python:3.14-slim@sha256:03d49e06b761277805c529646a538515c22d7b1e2240fc62b704b0e027a2ae2e AS base

# bwrap = the execution sandbox (AGENT_SANDBOX=bwrap); ca-certificates for upstream TLS.
# nftables = the service's own egress allowlist (deploy/entrypoint.sh). util-linux supplies setpriv, which
# deploy/entrypoint.sh uses to drop root again the moment the rules are in.
# passwd and login.defs: the base carries 1:4.17.4-2 and Debian's fix is 1:4.17.5-0+deb13u1. Drop that
# upgrade once python:3.14-slim carries the fixed version.
RUN apt-get update && apt-get install -y --no-install-recommends \
        bubblewrap ca-certificates nftables util-linux \
    && apt-get install -y --no-install-recommends --only-upgrade passwd login.defs \
    && rm -rf /var/lib/apt/lists/*

ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
# Runtime deps from requirements.txt, the hashed lock scripts/lock.sh compiles from requirements.in. Local dev
# installs the same file (Makefile), so the image and a dev venv can't drift. pip refuses a package the lock
# doesn't name, or a file whose hash it doesn't hold. (build context = sandbox/.)
COPY requirements.txt /tmp/requirements.txt
RUN pip install --require-hashes --only-binary :all: -r /tmp/requirements.txt

# Non-root by default (defense-in-depth) AND required for bwrap in a container: tested under Docker, the
# server (uid 10001) uses bwrap's unprivileged user-namespace path; root instead takes the privileged mount
# path which fails "make / slave: EPERM" inside a container. Fly's Firecracker is a real-kernel microVM, so
# its userns support is unverified — if bwrap can't start there, --build-arg RUN_USER=root is the fallback
# (privileged caps, no userns). Keep AGENT_SANDBOX_REQUIRED=1 so a broken sandbox fails closed, never leaks.
RUN useradd -m -u 10001 agent
WORKDIR /srv
COPY api/ /srv/api/
COPY deploy/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --from=seccomp /tmp/seccomp.bpf /etc/agent-sandbox/seccomp.bpf
RUN mkdir -p /data && chown -R agent:agent /srv /data && chmod +x /usr/local/bin/entrypoint.sh
# The container starts as ROOT and entrypoint.sh drops to uid 10001 before exec'ing the server. That is a
# narrower thing than it looks: root exists for the length of one `nft -f`, and the server still runs as
# 10001 under bwrap's unprivileged user-namespace path, which is what the note above requires. Installing
# packet filters needs NET_ADMIN and there is no way to have it later — a process that has already dropped
# cannot pick it back up. Set AGENT_RUN_UID=0 to skip the drop (local debugging only; bwrap will then take
# the privileged mount path and fail in a container).
ARG RUN_USER=root
USER ${RUN_USER}
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

# The commit this image was built from, so /healthz can name it. Deliberately LAST of the build args —
# it changes every build, and anything below it is re-run each time. Unset is reported as "unknown"
# rather than omitted: a deploy that forgot --build-arg GIT_SHA must look different from one that has
# it, or "which code is running" becomes unanswerable exactly when a tester reports something odd.
ARG GIT_SHA=""
ENV AGENT_BUILD_SHA=${GIT_SHA}

# The DB lives on a mounted volume.
ENV AGENT_DB_PATH=/data/tasks.db \
    AGENT_SANDBOX=bwrap \
    PYTHONUNBUFFERED=1
WORKDIR /srv/api
EXPOSE 8731

# serve.py is uvicorn with a bounded graceful shutdown on the stop signal.
CMD ["python", "serve.py"]
