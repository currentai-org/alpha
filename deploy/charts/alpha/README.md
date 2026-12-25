# alpha Helm chart

Alpha's chat web app and its background worker on Kubernetes, from the same signed image `deploy/compose.yaml`
runs (`ghcr.io/currentai-org/alpha`, pinned to the release tag). Postgres, the S3-compatible bucket and the
sandbox service are outside this chart: point it at your own, and install the sandbox service from
`sandbox/deploy/charts/sandbox`.

## What it renders

| compose service    | here                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `web`              | `<release>-web` Deployment and Service (port 80 to the container's 3000)                   |
| `worker`           | `<release>-worker` Deployment, `build/cli/worker.mjs`, compose's heartbeat check as liveness |
| `web`'s `.env`     | one Secret (`envFrom`), and `config` / `extraEnv` as plain variables                       |
| `./config` mount   | `modelsFile`, a ConfigMap at `/config/models.json` named by `ALPHA_MODELS_FILE`            |
| `agent-token` mount | `AGENT_SERVICE_TOKEN` in the Secret, added to the allowlist whenever `sandboxUrl` is set   |
| `db`, `files`      | not rendered: `DATABASE_URL` and `CUSTODIAL_S3_*` name your own                            |

Also a ServiceAccount (IRSA annotation from `serviceAccount.irsaRoleArn`; EKS Pod Identity needs only the
association), and NetworkPolicies.

## Secrets

One Secret holds every secret variable web and the worker read, and only the keys in `secret.keys` and
`secret.optionalKeys` enter it.

- `externalSecrets.enabled: true` (the default): an External Secrets `ExternalSecret` maps each allowed key
  from one remote secret (`externalSecrets.remoteKey`) through `externalSecrets.secretStoreRef`. Every key in
  the allowlist must exist in the remote secret.
- `externalSecrets.enabled: false`: a plain Secret from `secretValues`. A key outside the allowlist, or a
  required key left out, stops the render.

Under IRSA or Pod Identity, remove `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` from `secret.keys`: the app
reads the bucket through the AWS SDK's default chain, which then takes the role.

The sandbox token is a JWT signed with the sandbox service's `WEBUI_SECRET_KEY` (compose's stacks instead give web
the key as `AGENT_SERVICE_KEY`, and web signs a five-minute token for each call):

```sh
python -c 'import jwt,sys; print(jwt.encode({"sub": "alpha-web"}, sys.argv[1], algorithm="HS256"))' "$WEBUI_SECRET_KEY"
```

## Network policy

A default deny on this release's pods, then:

- ingress to web's port from `networkPolicy.webIngressFrom` (any source when empty);
- egress from web and the worker to DNS, and to the peers under `networkPolicy.egress`: `database`,
  `bucket`, `sandbox` (only when `sandboxUrl` is set) and `modelProvider`. An entry whose `to` is empty opens
  nothing. `database` is empty by default, so set it;
- anything else (a reranker, SearXNG, SMTP) in `networkPolicy.extraEgress`.

## Edition

`config.ALPHA_EDITION` is `selfhost`, as in compose. Set it to `""` for the hosted edition, which declines
every turn until a safety classifier is configured (`GUARD_SHADOW_URL` or `ZENTROPI_S1_ENDPOINT_URL`).

## Usage

```sh
helm install alpha deploy/charts/alpha -f my-values.yaml
```

`my-values.yaml` sets at least `publicOrigin`, `config.OPENAI_BASE_URL`, `config.CUSTODIAL_S3_ENDPOINT`,
`networkPolicy.egress.database.to`, and either `externalSecrets.remoteKey` or `externalSecrets.enabled: false`
with `secretValues`. `ci/kind-values.yaml` is a whole working set for a throwaway cluster.

A hook Job applies the database migrations on every install and upgrade, and Helm creates or updates web and the
worker only once it has finished (`templates/migrate-job.yaml`). The Job reads only `DATABASE_URL`, from its own hook Secret (or ExternalSecret)
`<release>-migrate`, so it can run on a first install before the release's own Secret exists. `helm uninstall` leaves
that hook Secret in place: delete it by hand when you remove a release.

`web.autoscaling.enabled: true` scales web on CPU with an HPA, between `minReplicas` and `maxReplicas`, and needs the
cluster's metrics server.
