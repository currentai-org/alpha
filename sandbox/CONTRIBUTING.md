# Contributing

This is the Public AI sandbox service: chat's code sandbox behind an MCP endpoint (an E2B microVM per
conversation by default, a hardened container per conversation for self-hosting, `bwrap` for local stacks).

## Dev setup

Requires Python 3.11+ and [uv](https://github.com/astral-sh/uv).

```
make venv     # creates .venv and installs requirements-dev.txt (runtime + test deps)
make test     # offline test suite — no network, no model, no Docker
make lint     # ruff check
make run      # the service on :8731 (bwrap backend)
```

`requirements.txt` is the single source of truth for **runtime** deps (the Dockerfile installs from
it). `requirements-dev.txt` adds the test/lint toolchain and is **not** in the image.

## Architecture

- **App** (`api/app.py`) — auth, the artifact download and delete routes, `/healthz`, `/metrics`, and
  the upkeep loops (idle reaper, retention).
- **Sandbox MCP** (`api/sandbox_mcp.py`) — the tools chat calls: `run_code`, `run_command`, `read_file`,
  `write_file`, `write_table`, `list_files`.
- **Backends** (`api/sandbox_backend.py`, `sandbox_e2b.py`, `sandbox_docker.py`) — where the code runs.

## Before you open a PR

- `make test` is green (the suite is offline and deterministic — it must stay that way).
- `make lint` is clean (`ruff`).
- New behavior gets a test. The security-relevant seams (auth, the sandbox profile, the fixed sandbox
  environment, path containment) especially must keep their regression coverage.
- Don't commit secrets. Tokens load from a local, gitignored env file or a path you set via env var;
  never hardcode a token or a personal absolute path.

## Reporting security issues

See [SECURITY.md](SECURITY.md) — report privately, not via a public issue.
