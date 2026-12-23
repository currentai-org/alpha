# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Removed
- The agent engine. The service no longer runs agent tasks: `/run*`, `/route`, the model gateway (the proxy
  role), the Hermes and Kilo harnesses and their ACP clients, the agent sandbox tier and every probe and shell
  harness that drove them are gone. The service is now only chat's code sandbox: `/mcp`, the artifact
  download route, the conversation and account delete and migrate routes, `/healthz` and `/metrics`. Task
  rows an earlier version wrote are kept only for retention, sign-in migration and account deletion.
- What was left of Hermes and Kilo: the Hermes patch directory, both CLIs in the E2B guest image (now the
  run-code libraries only), the `HERMES_ACP_TOOLSETS` and `AGENT_TOOLSETS` settings, and the unused
  `api/sandbox_egress.py`. The template keeps its `hermes` alias until the host Terraform is reworked.

### Added
- A `write_table` MCP tool that saves a table as `.xlsx` or `.csv` from typed columns. Money columns are rounded
  half-up to two decimals and, in a spreadsheet, get a `#,##0.00` number format; number, integer and text
  columns are written as given. An optional `totals` adds a Total row. `write_file` on an `.xlsx` path now
  points at it.
- A per-call command timeout: the caller sends `X-Agent-Sandbox-Timeout` in seconds, capped by
  `AGENT_SANDBOX_MCP_TIMEOUT_MAX_SECS` (120 by default). A call that names none keeps the 7 s default. Chat asks
  7 s on a chat turn and 120 s on a long task's turn, where every command used to stop at 7 s. On E2B a command
  that could outlive the sandbox's idle window moves the pause past its own end.
- Open-source scaffolding: Apache-2.0 `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, this changelog,
  and `pyproject.toml` (ruff + pytest + coverage config).
- `requirements-dev.txt` for the test/lint toolchain (kept out of the runtime image).
- GitHub Actions CI running ruff + the offline test suite with coverage.
- Unit coverage for the ACP front doors (`api/acp_server.py`, `api/acp_remote.py`) — secret
  scrubbing, the bwrap sandbox profile, and the prompt/step helpers.

### Changed
- Both images install Python packages with `pip install --require-hashes`. `requirements.txt` and
  `deploy/e2b-template/guest-libraries.txt` are now locks, compiled by `make lock` from the `.in` list beside each.
- Relicensed from Apache-2.0 to MIT; `LICENSE` holds the current terms.
- Migrated the test suite from the bespoke `check()` harness to **pytest** + `pytest-cov`.
- Pinned runtime dependencies in `requirements.txt` for reproducible builds.
- Dev/test scripts resolve the model token and env from documented, overridable env vars instead of
  hardcoded local paths.

### Earlier milestones (pre-changelog)
The service reached a deployed, validated state before this changelog began: a credential-split
app/proxy boundary, per-user budgets, a fail-closed bwrap sandbox, an SSE live event stream, a
multi-provider sovereign compute-router with failover, and a hybrid code-as-controller loop
(including a text-protocol mode for upstreams whose tool-calling serving is broken) that has since been
retired. `docs/decision-history.md` (not in the public snapshot) records
why past design calls were made.
