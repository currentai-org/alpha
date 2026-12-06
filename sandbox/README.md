# Public AI Sandbox Service

When a chat turn runs code, writes a file or lists a conversation's files, it calls
this service's MCP endpoint, and the code runs in a sandbox of that conversation's own: an E2B microVM by
default, a hardened container per conversation for self-hosting, or `bwrap` beside the app for local stacks.

It's a component of the [Public AI](https://aipotluck.org) stack that builds and deploys separately
from the web app, and it consumes the platform's shared auth rather than rebuilding it.

> **Local dev:** `make venv && make test` (offline test suite, no network/model/Docker).
>
> **In the public snapshot:** `docs/`, `fly/` and `deploy/aws/` hold the hosted deployment's notes and
> config and are left out, so the paths under them named in this README are not in that copy.

## What it serves

| Route | Who calls it | What it does |
|-------|--------------|--------------|
| `/mcp` | chat | `run_code`, `run_command`, `read_file`, `write_file`, `write_table`, `list_files` in the conversation's sandbox (`api/sandbox_mcp.py`) |
| `GET /sessions/{id}/artifacts/{path}` | chat | downloads a file the conversation's code wrote |
| `POST /sessions/delete` | chat | a deleted conversation's sandbox and workdir go with it |
| `POST /callers/delete`, `POST /callers/migrate` | chat | account deletion, and an anonymous session's rows following a sign-in |
| `GET /healthz`, `GET /metrics` | deploys, monitoring | build, isolation and backend state; call counters |

`api/store.py` keeps the per-conversation workdir map, plus the task rows an earlier version of this service
wrote, which stay only for retention, migration and deletion.

## Why it's safe to run strangers' code

- **Fail-closed sandbox.** By default (`AGENT_SANDBOX_BACKEND=e2b`) each conversation's code runs in its own
  E2B microVM, and a deploy missing the E2B config refuses to boot. The docker backend reaches Docker only
  through a socket proxy and starts each conversation's container unprivileged on a read-only root. The
  host-local runner (`AGENT_SANDBOX_BACKEND=bwrap`) executes under `bwrap` with `$HOME`, the durable store,
  and the app source replaced by empty tmpfs. With the sandbox off, the service refuses to run code.
- **No network for code** on every backend.
- **A fixed environment.** Every sandbox command gets only `sandbox_env`'s variables
  (`api/sandbox_backend.py`), never the service's own.

## Quickstart

```
make venv            # .venv + dev deps (uv)
make test            # offline suite: pytest + coverage
./smoke.sh           # starts the service locally on bwrap and runs one piece of code through /mcp
./sandbox-test.sh    # the sandbox's isolation, through /mcp: no $HOME secret, no network, fail-closed
```

## Deploy

- **`deploy/`** — `Dockerfile` (one image), `entrypoint.sh` (a default-deny egress allowlist around the
  service, then a drop to an unprivileged uid), `e2b-template/` and `e2b-link/` (the E2B guest image and the
  link to its hosts), and `aws/`, which stands the service up on EC2 beside the E2B hosts.
- **`deploy/env/`** — the runtime settings (the `[env]` table) the AWS deploy renders each container's env
  from, plus Doppler.
- **`fly/`** — scripts kept from when the service ran on Fly. No Fly app runs it now; the AWS deploy still
  uses `fly/verify-deploy.sh`, which checks the deployed build and runs one piece of code through `/mcp`.

## Platform integration

- **Auth** — a shared JWT, `WEBUI_SECRET_KEY` HS256 against the same secret chat signs its tokens with
  (`require_user` in `api/app.py`); the token must carry a caller. `AGENT_REQUIRE_ACCOUNT=1` refuses calls
  chat did not mark as a signed-in account.
- `AGENT_AUTH_DISABLED` is a dev-only escape hatch, never for a shared deploy.

## License · Security · Contributing

[MIT](LICENSE) · report vulnerabilities privately per [SECURITY.md](SECURITY.md) · dev setup
and PR expectations in [CONTRIBUTING.md](CONTRIBUTING.md).
