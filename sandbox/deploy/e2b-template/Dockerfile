# The guest image for a conversation's E2B sandbox: the run-code tools' libraries on Python, and nothing else. It
# carries no credential and no sandbox service code. Built by build.mjs on the E2B host's own template-manager.
FROM python:3.14-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
# What chat's run-code tools and the agent prompt offer (sandbox_mcp.py's tool descriptions, app.py's
# COMPUTATION_NOTE): guest-libraries.txt, E2B's standard code-interpreter list plus the office formats. The guest
# has no route to PyPI, so a library missing here can't be installed by the agent.
COPY guest-libraries.txt /tmp/guest-libraries.txt
# pip check: two pins here that conflict fail the build instead of installing a broken set.
RUN pip install -r /tmp/guest-libraries.txt && rm /tmp/guest-libraries.txt && pip check
