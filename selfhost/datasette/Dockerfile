# Datasette (Apache-2.0) with datasette-mcp (Apache-2.0), for the `data` compose profile: it serves the
# SQLite files in DATASETTE_DIR read-only, and datasette-mcp answers MCP at /-/mcp with tools that list
# the databases, read a schema and run one read-only SELECT. No upstream image carries Datasette 1.0,
# which datasette-mcp needs, so this one installs both from requirements.txt, every package pinned by hash
# (uv pip compile --generate-hashes from requirements.in). selfhost/ builds it from the checkout; each release
# publishes it as ghcr.io/currentai-org/alpha-datasette (.github/workflows/datasette-image.yml), which
# deploy/'s `data` profile pulls.
FROM python:3.14-slim@sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
COPY requirements.txt /tmp/requirements.txt
RUN pip install --require-hashes -r /tmp/requirements.txt && rm /tmp/requirements.txt
COPY serve.sh /usr/local/bin/serve.sh
RUN useradd -m -u 10002 datasette
USER datasette
EXPOSE 8001
ENTRYPOINT ["/usr/local/bin/serve.sh"]
