# Alpha on AWS

An OpenTofu root that runs Alpha from its published image on one EC2 host, with RDS Postgres for the database and an
S3 bucket for people's files. It is `deploy/compose.yaml`'s web service with the bundled Postgres and SeaweedFS
replaced by managed ones, for an organisation that would rather not keep a database on a single disk.

    one VPC (10.40.0.0/16 by default)
    ├─ host subnet:  EC2 t4g.small ── docker run ghcr.io/currentai-org/alpha@<digest>   (127.0.0.1:3000)
    │                 instance role: its env parameter, its DB password, its files bucket
    ├─ db subnets:   RDS Postgres 17, db.t4g.micro, encrypted, TLS verified, 7 days of backups
    └─ S3:           <name>-files-<account>, versioned (30 days of old versions), private, TLS only

The host pulls the image; nothing is built on it. It has no inbound rule: Session Manager and Run Command reach it from
the inside, which is how `stack.sh` releases and checks it.

## What it does not do yet

- **Serve the public.** Nothing listens beyond `127.0.0.1:3000`. Before anyone else uses it, put a TLS endpoint in
  front (a load balancer with an ACM certificate, or a proxy on the host) and set `PUBLIC_ORIGIN` to its https origin
  and `ALLOW_INSECURE_COOKIES=false`. This root has not been run with one.
- **Search, rerank and a safety screen.** The compose profiles are not here. Point the app at hosted ones through
  `SEARXNG_URL`, `RERANK_*` and `GUARD_SHADOW_URL` or `ZENTROPI_S1_ENDPOINT_URL` (all in `web.keys`); with no screen,
  turns go unscreened and the boot log says so.
- **Seal files under KMS.** With `CUSTODIAL_SEAL_WRITES=true` and `CUSTODIAL_MASTER_KMS_KEYS`, add the `host_role_arn`
  output to each key's grants: off Vercel the app's KMS client uses the instance role.

## Stand it up

Needs `tofu` 1.13, AWS CLI v2, `jq`, `curl`, `python3`, and `doppler` if the keys come from Doppler. An admin profile
for the account and an S3 bucket for state.

    export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
    deploy/aws/stack.sh apply                   # 24 resources; RDS takes about 8 minutes
    DOPPLER_PROJECT=<p> DOPPLER_CONFIG=<c> deploy/aws/stack.sh env   # or ENV_FILE=<file>
    deploy/aws/stack.sh release                 # pulls the image, waits for /healthcheck
    deploy/aws/stack.sh smoke                   # one guest chat turn through your model

`env` takes the keys `web.keys` lists, fails on a missing required one, and adds `ALPHA_IMAGE`: the digest of the
release tag `../compose.yaml` pins (or of `ALPHA_IMAGE` when you set it). The host fixes the rest: the database URL,
built from RDS's secret at each start; the files bucket; `ALPHA_EDITION=selfhost`; `PG_POOL_MAX=10`.

To upgrade, change the tag in `../compose.yaml` (or set `ALPHA_IMAGE`), then `env` and `release`. Migrations run on
every start.

A second stack in the same account is a workspace: `STACK=<name>` names its workspace and its resources
(`alpha-web-<name>`); the default workspace holds the stack named `web` (`alpha-web`). Pass `-var vpc_cidr=` for a
second range.

## Backups

RDS keeps 7 days of automated backups with point-in-time restore (`db_backup_days`), and a final snapshot on destroy.
The bucket keeps every overwritten or deleted file for 30 days. `stack.sh restore-check` proves both: it snapshots
the database, restores the snapshot to a new instance, compares the conversation count, deletes both; then it writes a
probe file with the app's own credentials, deletes it and brings it back from its previous version.

Deletion protection is on, and the bucket refuses to be destroyed with files in it, unless `-var disposable=true`,
which is for rehearsals only.

## Inputs

`stack` (`web`), `region` (`eu-central-1`), `vpc_cidr` (`10.40.0.0/16`), `instance_type` (`t4g.small`),
`db_instance_class` (`db.t4g.micro`), `db_storage_gb` (20), `postgres_version` (`17`), `db_backup_days` (7),
`disposable` (false), `ami` (empty reads Amazon Linux 2023's current arm64 image). `deploy/SIZING.md` says when to go
bigger.

## Cost

Roughly 35 to 40 USD a month in `eu-central-1` at the defaults, from on-demand list prices (not a measured bill):
the host about 14, the database about 13 plus 2.50 for its disk, the host's disk 2.50, its public IPv4 address 3.60,
and S3 by use.

## Tear it down

    deploy/aws/stack.sh apply -var disposable=true     # only once nothing in it is worth keeping
    deploy/aws/stack.sh destroy -var disposable=true

The apply turns deletion protection off and lets the bucket go with its files; destroy then removes everything and the
env parameter, which no state holds. Destroying without `disposable` keeps a final snapshot `<name>-final` and stops at
the bucket while it holds files.
