# Alpha on AWS

An OpenTofu root that runs Alpha from its published image on one EC2 host. The database and people's files are either
this stack's own (RDS Postgres and an S3 bucket, the defaults) or wherever the app's config already keeps them
(`-var database=external`, `-var files=external`). The first is `deploy/compose.yaml`'s web service with managed
Postgres and storage in place of the bundled ones. The second moves a running deployment's compute and nothing else:
the same config, the same database, the same files.

    one VPC (10.40.0.0/16 by default)
    ├─ host subnet:  EC2 t4g.small ── docker run ghcr.io/currentai-org/alpha@<digest>   (127.0.0.1:3000)
    │                 instance role: its env secret, and its DB password and files bucket when it has them
    ├─ db subnets:   RDS Postgres 17, db.t4g.micro, encrypted, TLS verified, 7 days of backups
    └─ S3:           <name>-files-<account>, versioned (30 days of old versions), private, TLS only

The host pulls the image; nothing is built on it. It has no inbound rule: Session Manager and Run Command reach it from
the inside, which is how `stack.sh` releases and checks it.

## What it does not do yet

- **Serve the public.** Nothing listens beyond `127.0.0.1:3000`. Before anyone else uses it, put a TLS endpoint in
  front (a load balancer with an ACM certificate, or a proxy on the host) and set `PUBLIC_ORIGIN` to its https origin
  and `ALLOW_INSECURE_COOKIES=false`. This root has not been run with one.
- **Change the host without downtime.** A changed setup replaces the host, and the old one goes before the new one
  is up, so nothing serves for several minutes. Fine while nothing serves from it; the public endpoint should bring
  a swap that starts the new host first.
- **Search, rerank and a safety screen on the host.** The compose profiles are not here. Point the app at hosted ones
  through `SEARXNG_URL`, `RERANK_*` and `GUARD_SHADOW_URL` or `ZENTROPI_S1_ENDPOINT_URL`. With the self-host edition and
  no screen, turns go unscreened and the boot log says so; the hosted edition refuses them instead.
- **Grant itself the custodial keys.** With `CUSTODIAL_SEAL_WRITES=true` and `CUSTODIAL_MASTER_KMS_KEYS`, off Vercel
  the app's KMS client uses the instance role and ignores `CUSTODIAL_KMS_ROLE_ARN`. Both sides need a grant: apply
  this root with `-var 'custodial_key_arns=["<key ARN>"]'`, and each key's stack (`custodial-kms/deploy/aws`) with
  `-var 'app_principal_arns=["<host_role_arn>"]'`.

## Stand it up

Needs `tofu` 1.13, AWS CLI v2, `jq`, `curl`, `python3`, and `doppler` if the keys come from Doppler. An admin profile
for the account and an S3 bucket for state.

    export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
    deploy/aws/stack.sh apply                   # shows the plan, asks yes; 25 resources; RDS takes about 8 minutes
    DOPPLER_PROJECT=<p> DOPPLER_CONFIG=<c> deploy/aws/stack.sh env   # or ENV_FILE=<file>
    deploy/aws/stack.sh release                 # pulls the image, waits for /healthcheck
    deploy/aws/stack.sh smoke                   # one guest chat turn through your model

`env` takes the keys `web.keys` lists, fails on a missing required one, and adds `ALPHA_IMAGE`: the digest of the
release tag `../compose.yaml` pins (or of `ALPHA_IMAGE` when you set it). `ENV_FILE` alone, or beside Doppler, supplies
keys too, and its values win. The host fixes the rest: with its own database, the URL, built from RDS's secret at each
start; with its own bucket, the file backend; and `PG_POOL_MAX=10`. The edition is the env's `ALPHA_EDITION`, or
`selfhost` when it has none.

## Moving a hosted deployment here

To run an existing deployment, such as alpha.aipotluck.org, on this host with its config, database and files
unchanged:

    deploy/aws/stack.sh apply -var database=external -var files=external
    KEYS=all DOPPLER_PROJECT=<its project> DOPPLER_CONFIG=<its config> deploy/aws/stack.sh env
    deploy/aws/stack.sh release

`KEYS=all` reads the deployment's real config, so never point it at a production config from a rehearsal or from CI:
only the production stack's own apply reads it. Rehearse with the deployment's preview config.

The values go to one place: the Secrets Manager secret `<name>/env` (the `env_secret` output), as a new version on
each `env`. It is Secrets Manager because a hosted config is over 8 KB, past SSM's largest parameter. User data and
state hold only the secret's name. At each start the host copies the values to `/var/lib/alpha-web/app.env`, readable
by root only, on its encrypted disk, and passes them to the container.

`KEYS=all` takes every key the config holds except the ones that only mean something on another platform
(`VERCEL_*`, `DOPPLER_*`, `AWS_*`, `CUSTODIAL_KMS_ROLE_ARN`) and `PG_POOL_MAX`, which this long-lived host sets
itself; the names it drops are printed. The hosted config's `ALPHA_EDITION=hosted` and `DEPLOY_ENV=production` come
with it, so the safety screens fail closed exactly as they do on Vercel. Before this host serves it:

- grant `host_role_arn` on each custodial key the config names, both sides (above), or sealed files stop opening;
- put the TLS endpoint in front and move the hostname (above), and keep `PUBLIC_ORIGIN` as the config has it.

To upgrade, change the tag in `../compose.yaml` (or set `ALPHA_IMAGE`), then `env` and `release`. Migrations run on
every start.

A second stack in the same account is a workspace: `STACK=<name>` names its workspace and its resources
(`alpha-web-<name>`); the default workspace holds the stack named `web` (`alpha-web`). Pass `-var vpc_cidr=` for a
second range.

## A worker for a deployment that runs elsewhere

A web on Vercel runs no background process, so its long tasks (`WORKER_LONG_TASKS`) and queued jobs need a worker
somewhere. `-var role=worker` makes this root's host that worker: the same image with `build/cli/worker.mjs`, as
`deploy/compose.yaml`'s worker service runs it, publishing no port. It takes jobs from the queue in the deployment's
database (schema `pgboss`), so it needs the same config as the web it serves:

    STACK=worker deploy/aws/stack.sh apply -var role=worker -var database=external -var files=external
    STACK=worker KEYS=all DOPPLER_PROJECT=<its project> DOPPLER_CONFIG=<its config> deploy/aws/stack.sh env
    STACK=worker deploy/aws/stack.sh release
    STACK=worker deploy/aws/stack.sh smoke

`release` and `smoke` read the worker's heartbeat file, which it writes at start and after every job: healthy under
150 seconds old. Run the release the web runs (`ALPHA_IMAGE`), since the web applies the migrations both read. Turn
`WORKER_LONG_TASKS` on in the web's config only once `smoke` passes.

The worker also runs the daily cleanup and the minute's probes (`web/src/lib/chat/server/worker/schedules.ts`).
`web/vercel.json` registers no cron, so a web on Vercel with no worker runs neither.

### The develop worker follows main

`.github/workflows/worker-develop.yml` keeps the hosted develop worker on main with no hand step. When `deploy.yml`
succeeds for a push to main, after it has migrated develop's database, it builds that commit's image through
`image.yml` (scans, signature, smokes), then runs `env` with that digest and
`KEYS=all`, `release`, `revision` (the container's image and its `org.opencontainers.image.revision` label must be
that digest and that commit) and `smoke`. A run whose commit is no longer main's tip does nothing. Until the steps
below are done it leaves a notice and builds nothing. Once, as the account's admin and a repository admin:

1. Apply the CI roles with the develop stack. On develop this adds the worker's role, `alpha-worker-deploy-develop`
   (`sandbox/deploy/aws/e2b/ci-role/worker-deploy.tf`): state read, `PutSecretValue` on the worker's env secret, Run
   Command on the host tagged `project=alpha-web`, `stack=worker`. Pass `-var worker_stack=<name>` if the worker's
   stack is not named `worker`, and set `WORKER_STACK` in step 3 to the same name.

       AWS_PROFILE=<admin profile> STATE_BUCKET=<state bucket> STACK=develop \
         ALPHA_SUBJECT='repo:<owner>@<owner id>/<repo>@<repo id>' deploy/aws/standup/step1-ci-roles.sh

   It plans 2 more resources than before on develop and prints `worker_role_arns` with the other outputs. An existing
   installation also sets `E2B_NAME_PREFIX` and `DEPLOY_ROLE_PREFIX` to its live names, as the script's header says.

2. Create the `worker-develop` environment with a deployment branch rule that admits `main` only:

       gh api -X PUT repos/<owner>/<repo>/environments/worker-develop \
         -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
       gh api -X POST repos/<owner>/<repo>/environments/worker-develop/deployment-branch-policies -f name=main -f type=branch

3. Set its variables: the role ARN from step 1, the bucket the worker stack's state is in (the role reads only the
   bucket step 1 was given, so they must be the same), and the develop config the web the worker serves runs on.

       gh variable set WORKER_AWS_DEPLOY_ROLE_ARN --env worker-develop --body '<worker_role_arns.develop>'
       gh variable set WORKER_AWS_STATE_BUCKET --env worker-develop --body '<state bucket>'
       gh variable set WORKER_DOPPLER_PROJECT --env worker-develop --body '<project>'
       gh variable set WORKER_DOPPLER_CONFIG --env worker-develop --body '<develop config>'

4. Create a read-only Doppler service token for that one config and put it in the environment's secret. Never a
   production config: `KEYS=all` copies the whole config to the worker.

       doppler configs tokens create worker-develop-ci --project <project> --config <develop config> --plain \
         | gh secret set DOPPLER_TOKEN_WORKER_DEVELOP --env worker-develop

The next push to main releases the worker; `workflow_dispatch` on main does it at once.

## Backups

With `database=external` and `files=external` the backups are the providers' own (Neon's branch restore, the bucket's
versioning), and `restore-check` says so. With this stack's own: RDS keeps 7 days of automated backups with point-in-time restore (`db_backup_days`), and a final snapshot on destroy.
The bucket keeps every overwritten or deleted file for 30 days. `stack.sh restore-check` proves both: it snapshots
the database, restores the snapshot to a new instance, compares the conversation count, deletes both; then it writes a
probe file with the app's own credentials, deletes it and brings it back from its previous version.

Deletion protection is on, and the bucket refuses to be destroyed with files in it, unless `-var disposable=true`,
which is for rehearsals only.

## Inputs

`stack` (`web`), `role` (`web` or `worker`), `database` (`rds` or `external`), `files` (`s3` or `external`), `region` (`eu-central-1`),
`vpc_cidr` (`10.40.0.0/16`), `instance_type` (`t4g.small`),
`db_instance_class` (`db.t4g.micro`), `db_storage_gb` (20), `postgres_version` (`17`), `db_backup_days` (7),
`disposable` (false), `ami` (empty reads Amazon Linux 2023's current arm64 image). `deploy/SIZING.md` says when to go
bigger.

## Cost

Roughly 35 to 40 USD a month in `eu-central-1` at the defaults, from on-demand list prices (not a measured bill):
the host about 14, the database about 13 plus 2.50 for its disk, the host's disk 2.50, its public IPv4 address 3.60,
S3 by use, and 0.40 for the env secret.

## Tear it down

    deploy/aws/stack.sh apply -var disposable=true     # only once nothing in it is worth keeping
    deploy/aws/stack.sh destroy -var disposable=true

The apply turns deletion protection off and lets the bucket go with its files; destroy then removes everything, the
env secret included. Destroying without `disposable` keeps a final snapshot `<name>-final` and stops at
the bucket while it holds files.
