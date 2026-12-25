# The agent service on AWS, beside the E2B hosts

The agent service (`api/app.py`) on EC2, in the same account and region as an E2B stack (`../e2b/`), so the agent reaches E2B over a VPC peering and the WireGuard link app
(`../../e2b-link/`) is no longer needed. Nothing here is tied to one account: the account is whatever `AWS_PROFILE` names, the region is `var.region`, and the state bucket is passed at
init, so standing it up in a second account is the same steps with a different profile and bucket.

## What it builds

```
web app ──HTTPS──▶ ALB ──host: agent_hostname──▶ agent instance :8731 ──peering──▶ E2B host :3000, :3002
```

- **Its own VPC** (`10.20.0.0/16`), peered to the E2B stack's VPC (found by its `Name` tag, `var.e2b_name`). Not
  subnets inside the E2B VPC: an E2B host cutover builds a new VPC and destroys the old one, and a subnet of ours
  would block that destroy. A cutover now means `-var e2b_name=<new stack>` and a re-apply here, which moves only
  the peering.
- **One instance**, the agent, which holds no model token: the chat makes every model call. It is a Nitro type
  that encrypts in transit, so Embed's plain-HTTP ports never cross a network in the clear. No SSH; shell access is
  SSM.
- **The agent's `/data`** (tasks.db, session scratch) is its own encrypted EBS volume with `prevent_destroy`, so it
  outlives an instance replacement.
- **An ALB with one ACM certificate** for the agent's name, TLS 1.2+, HTTP redirected. The security groups admit
  the instance's port only from the ALB.
- **The containers cannot reach instance credentials**: IMDSv2 with a hop limit of 1. The agent's egress allowlist
  (`deploy/entrypoint.sh`) runs inside its own container network namespace with `NET_ADMIN`.

## Sizing

The agent runs on a `c7i.xlarge` (4 vCPU, 8 GiB) with a 20 GB `/data` volume. The ALB checks
`GET /healthz` every 15 s, and its 300 s deregistration delay matches the agent's drain on shutdown.

## Monthly cost (on-demand list prices in one EU region, 730 hours)

| item | USD |
|---|---|
| agent, c7i.xlarge at $0.2037/h | 148.70 |
| ALB, $0.027/h plus about one LCU at $0.008/h | 25.55 |
| gp3, 60 GB (40 root, 20 data) at $0.0952/GB | 5.71 |
| public IPv4, one instance and two ALB nodes at $0.005/h | 10.95 |
| one advanced-tier SSM parameter | 0.05 |
| **total, before data transfer and S3 (a few dollars)** | **about 191** |

Prices from the AWS Price List API; other regions differ. A one-year Compute Savings Plan takes roughly a quarter
off the instance. A test stack that never sees load can run its agent on a `c7i.large` (about $74 less).

## Secrets and env

Nothing secret is in Terraform state. `deploy.sh` renders the agent's env from three sources (`render_env.py`)
and writes it to one SecureString parameter, which only the agent's instance can read:

1. the tracked env table (`deploy/env/agent.toml`), so a limit change lands in one reviewed file;
2. the Doppler keys named in `agent.keys`, plus the stack's own `agent.<stack>.keys` where one exists, from the Doppler project `agent-service` and the config named by `DOPPLER_CONFIG` (required; there is
   no default). `agent.production.keys` carries production's staged permission policy, trust thresholds and slot
   capacity, and the render refuses a production agent env whose policy is `allow` or missing;
3. this stack's addresses from `tofu output deploy`: the E2B URLs.

A key missing from Doppler stops the deploy and is named; values are never printed. The host keeps the env
of its current and previous release in a root-only directory on its encrypted volume, so a rollback runs the
previous release with its own env.

**Before the first deploy**, the Doppler config needs every key `agent.keys` and the stack's
`agent.<stack>.keys` name: `E2B_TEMPLATE` and the rest. The agent's `E2B_API_KEY` comes from the E2B
stack's SSM parameter (`tofu output team_key_parameter` in `../e2b`), which `deploy.sh` reads itself. Copy each value into the Doppler config, not into a file.

## Stand up

With an admin profile for the account that holds the E2B stack. Nothing here touches the E2B stack's own state; it
adds one route and two security-group rules to the E2B side.

    cd sandbox/deploy/aws/agent
    export AWS_PROFILE=<account admin profile>
    # once per account: the versioned, KMS-encrypted, public-blocked state bucket ../e2b uses works here too
    tofu init -backend-config=bucket=<state bucket> -backend-config=region=<region>
    VARS="-var e2b_name=<E2B stack name> -var agent_hostname=<agent name>"

    # 1. The certificate alone, then its validation records.
    tofu apply $VARS -target=aws_acm_certificate.this
    tofu output certificate_validation_records   # add it as a CNAME in the name's DNS zone

    # 2. Everything else. The apply waits (up to 30 min) for the certificate to validate.
    tofu apply $VARS
    tofu output alb_dns_name                       # CNAME the agent's name to this

    # 3. The release: source, env, then the agent.
    export DOPPLER_CONFIG=<config holding this stack's keys>
    ./deploy.sh --check-source
    ./deploy.sh

`deploy.sh` refuses unless `sandbox/` is clean and matches the commit it deploys: `AGENT_DEPLOY_REF` (a
tag or a sha) when set, otherwise the checkout's own commit. That commit must be on `main`'s history; `main` moving
on after it doesn't matter. It uploads that commit's `sandbox/` tree, writes the env
parameter, then runs `potluck-release` on the host over SSM. The host builds the image, restarts the container
and waits for its own `/healthz` (the agent's must name the new commit); when that fails it switches back to the
previous release and the deploy stops. Last, the script checks that the public agent name, through the ALB, serves
the new commit. `AGENT_AWS_DEPLOY_UNMERGED=<reason>` is the break-glass for a commit not yet on `main`.

A second stack (production beside a test stack) is the same steps in its own workspace
(`tofu workspace select -or-create production`), with `-var stack=production`, its own `e2b_name`, a
`vpc_cidr` that does not overlap the first (`10.21.0.0/16`) and its own `DOPPLER_CONFIG`.

## First deploy checklist

1. **Stand up** as above.
2. **Health-check the stack** before anything points at it:
   - `curl https://<agent name>/healthz`: status ok, and the build is the commit you deployed.
   - The build stamp and then a real task: `cd sandbox && AGENT_BASE=https://<agent name>
     AGENT_SMOKE_TOKEN=<from Doppler> scripts/verify-deploy.sh`. The task runs code, so it proves the agent reached
     E2B over the peering.
3. **Point the web app at it**: the web app finds the agent by `SANDBOX_URL` and sends `AGENT_SERVICE_TOKEN`
   as its bearer, an HS256 token signed with the agent's `WEBUI_SECRET_KEY`. Set the URL to
   `https://<agent name>`, keeping the old value to go back to.
4. **Watch** agent-mode turns succeed in the agent's logs.
5. **Roll back** a bad release with `./deploy.sh --rollback`, which returns the host to its previous release.

`.github/workflows/agent-service-deploy.yml` runs `deploy.sh` from CI. Target `preview` deploys `main` to the develop
pair from the `agent-develop` environment, which admits only `main`; a push to `main` that changes `sandbox/` runs
it, and it can also be run by hand (`workflow_dispatch`). Target
`production` deploys the `v*` tag the run is on from the `production` environment, which admits only `v*` tags;
`deploy.yml` starts that run on each release, after the web app serves it. Each
environment holds its stack's deploy role and E2B role (`AGENT_AWS_DEPLOY_ROLE_ARN_*`, `E2B_CI_ROLE_ARN_*`), its host
group (`E2B_HOST_GROUP_*`), the state bucket (`AGENT_AWS_STATE_BUCKET`), and a read-only Doppler service token for the
stack's one config (`DOPPLER_TOKEN_AGENT_SERVICE_STG` or `_PRD`). It verifies with `scripts/verify-deploy.sh` and, when that fails, runs `deploy.sh --rollback` and verifies the build that was serving. A
develop deploy then runs the sandbox contract suite on the develop E2B host. A run with any value missing fails.

## Changing a host

The instance ignores later changes to its image and boot script, so an apply never replaces a serving host as a side
effect. To change it on purpose: `tofu apply -replace='aws_instance.host["agent"]'` (its data volume
re-attaches), then `./deploy.sh` to release onto it. The agent is down for the replacement, a few
minutes; on a test stack that is acceptable, and production should point `SANDBOX_URL` at a second stack instead.

## A second account

Same steps in the other account once its E2B stack exists: its own admin profile, its own state bucket at init, and
the same Doppler keys in the organisation's Doppler. Nothing in this directory names an account.
