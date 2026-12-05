# Security Policy

This service runs **model-driven shell commands** on behalf of API callers, so its security
posture is part of its design, not an afterthought. If you find a vulnerability, please report it
privately first.

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a
vulnerability**, with a description, reproduction steps, and impact. Please do **not** open a public
issue or PR for security reports. We'll acknowledge receipt within **7 days** and aim for an initial
assessment within **30 days**, then coordinate a disclosure timeline with you — defaulting to
**90 days** from the initial report unless circumstances warrant otherwise. The repository's root
`SECURITY.md` covers the rest of the snapshot.

## Security model (what the design already enforces)

- **Sandbox, fail-closed.** Code runs in an E2B microVM per conversation, a hardened container per
  conversation (docker backend), or `bwrap` beside the app with the durable store, `$HOME` and app source
  replaced by empty tmpfs, so one caller's code can't read another's. With the sandbox off, the service
  refuses to run code at all.
- **No network for code.** The run-code sandbox reaches nothing: E2B denies all egress, the docker backend
  starts containers with no network, and bwrap unshares the network namespace.
- **No service secret in the code's environment.** Every sandbox command gets only a fixed set of
  variables (`sandbox_env` in `api/sandbox_backend.py`), never the service's own.
- **Bearer-gated MCP.** `/mcp` requires a signed bearer token naming the caller, and can require a
  signed-in account.

These guarantees are covered by the offline test suite (`make test`) and `sandbox-test.sh`.

## Scope

In scope: the sandbox service code in this repository (`api/`, `deploy/`, `scripts/`).
Out of scope: the sandbox hosts' own software (E2B, Docker) and third-party providers.
