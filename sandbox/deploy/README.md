# Deploy — the sandbox service image

Deploys: [`aws/agent/README.md`](aws/agent/README.md), EC2, the only deploy path.

The image runs `app.py`: chat's code sandbox behind `/mcp`, the artifact download route, and the
conversation and account delete routes, with a durable sqlite store. Code runs in the sandbox
`AGENT_SANDBOX_BACKEND` names: docker by default, bwrap beside the
app for local stacks. `entrypoint.sh` installs a default-deny egress allowlist (nftables) around the service before
dropping privileges.

## Demo without a deploy
For showing it off locally, use `../compose.yaml`:
```
docker compose up --build            # then: curl -s http://127.0.0.1:8731/healthz
```
It's a **trusted-local** demo (auth off) — don't expose it to the internet as-is. Build/validate the image
first with `deploy/build.sh` (needs docker daemon access), and run `deploy/smoke-compose.sh` for one code call
through the running container.
