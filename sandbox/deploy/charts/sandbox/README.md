# sandbox Helm chart

Alpha's sandbox service (`sandbox/api`, compose's `agent` service), where chat runs code and reads and writes
files for signed-in people. Chat's web and worker reach it at this chart's Service, which the alpha chart takes
as `sandboxUrl` (`http://<release>` in the same namespace).

## Architecture

- **The service:** one pod running the image's own entrypoint and `python serve.py` on `:8731`, as uid 10001,
  with its SQLite task store on a ReadWriteOnce volume (`strategy: Recreate`, one replica).
- **The backend** (`backend`):
  - `docker` (the default): each conversation in a hardened container, through a Docker socket proxy named by
    `DOCKER_HOST` in `env`, with the sandbox image in `AGENT_SANDBOX_IMAGE` (pinned by digest).
  - `bwrap`: code as a child of the service process under bubblewrap. It needs unprivileged user namespaces,
    seccomp and AppArmor that allow them, and an unmasked `/proc`, and this chart's pod has none of them: the
    service boots and lists its tools, and every code call fails. The kind rehearsal uses it to test wiring only.
    The service never runs code without isolation: with no bwrap profile it refuses every call.
- **The Secret:** one Secret from an explicit key allowlist (`secret.keys` and `secret.optionalKeys`), as an External Secrets
  `ExternalSecret` (`externalSecret.enabled`, the default) or from `secretValues`. `WEBUI_SECRET_KEY` verifies chat's token; the alpha chart's README shows how
  to sign that token from it. No model provider key enters it: the service calls no model.
- **NetworkPolicy:** a default deny on this release's pods. Ingress on `:8731` from the pods matching
  `networkPolicy.clientPodSelector` (the alpha chart's). Egress to DNS, the Docker proxy's CIDR on `:2375`
  with the docker backend, and public HTTPS (`:443`, never RFC1918 or link-local) for the log sink.

## Usage

```sh
helm install sandbox sandbox/deploy/charts/sandbox -f my-values.yaml
```

A platform overlay sets `env.DOCKER_HOST`, `env.AGENT_SANDBOX_IMAGE`, `externalSecret.remoteKey` and `networkPolicy.dockerCidr`.
`ci/kind-values.yaml` is the rehearsal's set: the bwrap backend and External Secrets off.
