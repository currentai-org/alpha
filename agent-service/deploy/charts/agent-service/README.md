# agent-service Helm Chart

Generic Kubernetes Helm chart for Alpha's two-plane `agent-service` backed by remote E2B microVM sandboxes.

## Architecture

- **`<release>-app` (Plane B):** Runs `python serve.py` on `:8731` with a `20Gi` RWO PVC (`strategy: Recreate`), holds zero LLM provider tokens, mints grants via `<release>-gateway:8732`, and executes agent code on the peered E2B host (`:3000`/`:3002`).
- **`<release>-gateway` (Plane A):** Runs `python gateway_serve.py` exposing `:8732` (private grants from `agent-app` only) and `:8733` (nonce-authenticated model/MCP proxy reached by E2B sandboxes through public HTTPS Ingress).
- **Single-secret ESO split:** Syncs from one AWS Secrets Manager secret (`externalSecret.remoteKey`) into two separate Kubernetes Secrets (`agent-app` and `agent-gateway`) using explicit key allowlists (`appKeys` / `gatewayKeys`), keeping LLM provider keys out of `agent-app`.
- **NetworkPolicy:** Default-deny egress, allowing only DNS, `agent-app -> agent-gateway:8732`, `agent-app -> E2B:3000/3002`, and public HTTPS (`:443` excluding RFC1918/link-local). Gateway `:8732` accepts ingress solely from `agent-app`; `:8733` accepts ingress from `networkPolicy.albIngressCidrs`.

## Usage (ArgoCD Multi-Source)

Point Source 1 at `agent-service/deploy/charts/agent-service` in this repository and Source 2 (`ref: values`) at your private environment overlay setting `image.tag`, `externalSecret.remoteKey`, `app.gatewayPublicUrl`, `app.e2bApiUrl`, `app.e2bSandboxUrl`, and `networkPolicy.albIngressCidrs`.
