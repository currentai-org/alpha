# sandbox Helm chart

Alpha's sandbox service (`sandbox/api`, compose's `agent` service), where chat runs code and reads and writes
files for signed-in people. Chat's web and worker reach it at this chart's Service, which the alpha chart takes
as `sandboxUrl` (`http://<release>` in the same namespace).

## Architecture

- **The service:** one pod running the image's own entrypoint and `python serve.py` on `:8731`, as uid 10001,
  with its SQLite task store on a ReadWriteOnce volume (`strategy: Recreate`, one replica).
- **The backend** (`backend`):
  - `e2b` (the default, what the hosted service runs): each conversation in its own microVM on a peered E2B
    host, at `e2b.apiUrl` and `e2b.sandboxUrl`, with `E2B_API_KEY` from the Secret.
  - `bwrap`: code as a child of the service process under bubblewrap. It needs unprivileged user namespaces,
    seccomp and AppArmor that allow them, and an unmasked `/proc`, and this chart's pod has none of them: the
    service boots and lists its tools, and every code call fails. The kind rehearsal uses it to test wiring only.
    The service never runs code without isolation: with no bwrap profile it refuses every call.
  - Compose's `docker` backend is not offered: it creates a container per conversation through the node's
    Docker socket (behind the sockguard proxy), and a cluster gives a pod no such socket.
- **The Secret:** one Secret from an explicit key allowlist (`secret.keys` and `secret.optionalKeys`, plus
  `E2B_API_KEY` with the e2b backend), as an External Secrets `ExternalSecret` (`externalSecret.enabled`, the
  default) or from `secretValues`. `WEBUI_SECRET_KEY` verifies chat's token; the alpha chart's README shows how
  to sign that token from it. No model provider key enters it: the service calls no model.
- **NetworkPolicy:** a default deny on this release's pods. Ingress on `:8731` from the pods matching
  `networkPolicy.clientPodSelector` (the alpha chart's). Egress to DNS, the E2B CIDR on `:3000` and `:3002`
  with the e2b backend, and public HTTPS (`:443`, never RFC1918 or link-local) for the log sink.

## Usage

```sh
helm install sandbox sandbox/deploy/charts/sandbox -f my-values.yaml
```

A platform overlay sets `e2b.apiUrl`, `e2b.sandboxUrl`, `externalSecret.remoteKey` and `networkPolicy.e2bCidr`.
`ci/kind-values.yaml` is the rehearsal's set: the bwrap backend and External Secrets off.
