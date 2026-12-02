# The storage backup on AWS

The nightly copy of the custodial file store (`../../README.md`) as code: the snapshot bucket, the host role
that fills it, and a small EC2 host whose systemd timer runs the job's container once a day. Nothing here names an
account: the account is whatever `AWS_PROFILE` names, the region is `var.region`, and the state bucket is passed at
init, so standing it up in a second account is the same steps with a different profile and bucket.

It follows `agent-service/deploy/aws/agent/`: Terraform with one workspace per stack, env rendered from Doppler into
one SecureString parameter, source uploaded from git and built on the host, and a `deploy.sh` that refuses anything
but `main`'s tip or a release tag.

## Why a host with a timer, not a `schedule:` workflow

- **Where people's files travel.** The job downloads every stored file. On a CI runner that copy would pass through
  machines shared with every PR job and holding other secrets, and the runners are not in the files' region. Here it
  stays in one EU region, on a host that runs nothing else.
- **One pattern.** The agent hosts already build from an uploaded tarball and release over SSM. A Fargate task on an
  EventBridge schedule would cost a little less, but would add an image registry and a builder this repository runs
  nowhere else.

## What it builds

```
timer (daily, UTC) ─▶ job container ─HTTPS─▶ Hugging Face bucket (read-only token)
                                     └─PUT──▶ S3 gateway endpoint ─▶ snapshot bucket (host role, write-once)
```

- **The snapshot bucket**: versioned, SSE-S3, public access blocked, TLS-only policy, snapshots expiring after
  `retention_days` (30), overwritten versions after 7 days, `prevent_destroy`.
- **The writer** is the host's instance role, allowed `s3:PutObject` on `snapshots/*` and nothing else on the bucket.
  It cannot list, read or delete, and its credentials last hours and refresh themselves, so there is no long-lived key
  in Doppler or anywhere else. The bucket policy refuses any PutObject under `snapshots/` without `If-None-Match`, so
  no credential can replace a snapshot already written: a leaked one can add files but never erase or overwrite a
  backup.
- **The host**: one `t4g.micro` in a VPC of its own with no inbound rule, SSM for shell access, IMDSv2 with a hop limit
  of 2 so the job's container can take the role's credentials through Docker's bridge, and an S3 gateway endpoint so
  the snapshot traffic never leaves AWS's network. The timer is `Persistent`, so a run missed while the host was down
  happens at its next boot.

There is one stack, `production`. A preview store holds only test accounts' files, so it gets no backup, and
`deploy.sh` refuses `STACK=preview`.

## Monthly cost (eu-central-1, on-demand, 730 hours)

| item | USD |
|---|---|
| one t4g.micro at $0.0096/h | 7.01 |
| one 16 GB gp3 root volume at $0.0952/GB | 1.52 |
| one public IPv4 address at $0.005/h | 3.65 |
| snapshot storage, about 0.5 GB at $0.0245/GB, and about 7,000 PUTs at $0.0054 per 1,000 | 0.05 |
| **total, before data transfer (S3 over the gateway endpoint is free)** | **about 12** |

Prices from the AWS Price List API for eu-central-1. Storage and requests grow with the store: every run copies every
file.

## Secrets and env

`deploy.sh` renders the job's env (`render-env.mjs`) from the Doppler keys in `job.keys` plus the stack's bucket,
region, endpoint and label from `tofu output deploy`, and writes it to one SecureString parameter only the host
can read. A key missing from Doppler stops the deploy and is named; values are never printed.

The keys live in their own Doppler project, `storage-backup` (config `prd`; `DOPPLER_PROJECT` and `DOPPLER_CONFIG`
override). Not in the web app's project: that one syncs to the web deployments, and the job's whole design is that the
app holds neither of its credentials.

- `BACKUP_HF_TOKEN`: a fine-grained, **read-only** token on the store's bucket. Never the app's `HF_BUCKETS_TOKEN`,
  which can delete.
- `HF_BUCKETS_REPO` and `SLACK_ALERT_WEBHOOK`: the same values as the web app's config for that environment.
- `BACKUP_HEARTBEAT_URL` (optional): without it, a job that stops running altogether alerts nobody.

## Stand up

From a checkout of `main` (or of the release tag you deploy), with an admin profile for the target account. Nothing
here touches Vercel or DNS.

    cd storage-backup/deploy/aws
    export AWS_PROFILE=<account admin profile>
    tofu init -backend-config=bucket=<state bucket> -backend-config=region=eu-central-1
    tofu workspace select -or-create production
    tofu apply -var stack=production
    STACK=production ./deploy.sh --check-source
    STACK=production ./deploy.sh        # source, env, image; arms the timer

To stop a snapshot being deleted by mistake, or by a principal that can delete objects but not bypass a lock, add
`-var object_lock_days=<n>` (at most `retention_days`) to the first apply. It turns on S3 Object Lock in governance
mode: a version cannot be deleted before its lock ends without `s3:BypassGovernanceRetention`. A full admin holds
that permission (`AdministratorAccess` grants `s3:*`), so governance mode does not stop one. Compliance mode would, but
then nobody could delete a snapshot before its lock ends, a person's erasure included, and a rehearsal bucket could
not be torn down until then. The job also signs a SHA-256 checksum on every PUT,
which a locked bucket requires. Choose it at the first apply: on an existing bucket the provider plans a replacement,
which the bucket's `prevent_destroy` refuses. Tearing down a locked bucket needs that bypass permission, or a wait until the locks end.

`deploy.sh` deploys one commit: `STORAGE_BACKUP_DEPLOY_REF` (a sha or a release tag like `v1.2.3`) when set, otherwise
the checkout's own. That commit must be on `main`'s history; `main` moving on after it doesn't matter. It refuses
unless `storage-backup/` in the working tree is clean and matches that commit, uploads the commit's `storage-backup/` tree, writes the env parameter, then runs `potluck-release` on the host
over SSM. The host builds the image, checks that it loads `backup.mjs` and that the env carries every setting the job
requires, and only then switches to it and arms the timer. A failed check leaves the previous release in place.
With `STACK=rehearsal`, `STORAGE_BACKUP_DEPLOY_UNMERGED=<reason>` deploys a commit not yet on `main` into the scratch
account; production refuses it, so people's files only ever meet reviewed code.

`./deploy.sh --rollback` goes back to the previous release.

## Rehearse in a scratch account

Before an apply that changes the production stack, run the whole thing in an account holding nothing else. The
`rehearsal` stack takes its keys from the `stg` config, so it copies the preview store's test accounts' files and
never a person's, and any alert it sends is labelled `rehearsal`.

    export AWS_PROFILE=<scratch account admin profile>
    tofu init -reconfigure -backend-config=bucket=<scratch state bucket> -backend-config=region=eu-central-1
    tofu workspace select -or-create rehearsal
    tofu apply -var stack=rehearsal
    STACK=rehearsal ./deploy.sh && STACK=rehearsal ./deploy.sh --run-now

Then the checks below. A preview-store run of about 9,000 files took 72 minutes. To tear it down:

1. Note the env parameter (`tofu output -json deploy | jq -r .env_param`), then run
   `tofu state rm aws_s3_bucket.backup`, since the snapshot bucket has `prevent_destroy`.
2. Run `tofu destroy -var stack=rehearsal`.
3. Empty the snapshot bucket of every version and delete marker (it is versioned), then delete it.
4. Delete that SSM parameter with `aws ssm delete-parameter`. `deploy.sh` writes it outside Terraform, so destroy
   leaves it, and it holds the rehearsal's env.
5. Delete the scratch state bucket, which also needs its versions removed.

## Verify a deploy

Run once without waiting for the timer: `./deploy.sh --run-now`, then follow the journal (the command is printed). The
run ends with one line, `{"backup":"ok",...}`. With an admin profile:

- `aws s3api head-object` on `snapshots/<snapshot>/MANIFEST.json` in `tofu output -raw backup_bucket`, where
  `<snapshot>` is the `snapshot` field of the run's `{"backup":"ok",...}` line: present.
- The writer's limits, from the host (`aws ssm start-session`), so the calls carry its role: a `GetObject` and a
  `DeleteObject` on that manifest are both refused. A `put-object --if-none-match '*'` onto the manifest answers 412,
  and with the admin profile a `put-object` onto it without `--if-none-match` is refused (403): no one can replace a
  snapshot.
- Restore one file: copy it out with the admin profile and compare its SHA-256 with the manifest's.

Then watch the next scheduled run: it leaves a manifest, and no failure alert reaches the alerts channel.

The privacy notice names where backups live and for how long; update it if a new stack changes the account's region
or `retention_days`.

## Changing the host

The instance ignores later changes to its image and boot script, so an apply never replaces it as a side effect. To
change it on purpose: `tofu apply -replace=aws_instance.host`, then `./deploy.sh`. Nothing on the host is state:
snapshots are in the bucket and the release is rebuilt from source.

## A second account

The same steps in the other account: its own admin profile, its own state bucket at init, and the same Doppler keys.
The bucket name carries the account id, so the two never collide.
