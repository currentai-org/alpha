# Deploy — the sandbox service image

Deploys: [`aws/agent/README.md`](aws/agent/README.md), EC2 beside the E2B hosts, the only deploy path. The Fly tooling in `../fly/` is retired.

The image runs `app.py`: chat's code sandbox behind `/mcp`, the artifact download route, and the
conversation and account delete routes, with a durable sqlite store. Code runs in the sandbox
`AGENT_SANDBOX_BACKEND` names: E2B in production (`e2b-link/`, `e2b-template/`, `aws/e2b/`), bwrap beside the
app otherwise. `entrypoint.sh` installs a default-deny egress allowlist (nftables) around the service before
dropping privileges.

## Demo without a deploy
For showing it off locally, use `../compose.yaml`:
```
docker compose up --build            # then: curl -s http://127.0.0.1:8731/healthz
```
It's a **trusted-local** demo (auth off) — don't expose it to the internet as-is. Build/validate the image
first with `deploy/build.sh` (needs docker daemon access), and run `deploy/smoke-compose.sh` for one code call
through the running container.
