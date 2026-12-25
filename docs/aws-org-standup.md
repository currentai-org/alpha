# Standing up the organization's AWS accounts

This is the packet for the administrator who owns the organization's AWS accounts. It stands up the hosted stack's
AWS pieces: the E2B sandbox hosts, the agent service, the CI roles that deploy them, the file backup,
the custodial file keys and, optionally, the web app. It covers AWS only.

## In 15 minutes

- **What you build.** One AWS account per environment: a non-production account runs the `develop` stack and a
  production account runs the `production` stack. Each holds its own state bucket, CI roles, E2B host and agent host,
  and you run steps 0 to 3 once in each. The custodial keys go in a keys account of their own (step 6), and the
  backups in a backup account (step 5). The region is a variable in every root, default `eu-central-1`. The step
  scripts read it from `REGION` and pass it to the root, its state backend and every AWS CLI call, so change it with
  `REGION=<region>`, never with `-var region=`, which would leave the backend and the CLI calls in `eu-central-1`.
- **Where the time goes.** The waits: the vCPU quota request, and the DNS admin twice per environment (certificate
  validation, then the service names).
- **Who does what.** You run every apply: each creates IAM. The engineer who runs production does every deploy,
  every GitHub variable and secrets-store change, and every cutover. You send back names and ARNs, never secret
  values.
- **Every step plans first.** Each script shows its plan and applies only that saved plan, after you type `yes` at a
  terminal (or with `APPLY=1`). The plan file lives in a private temporary directory deleted when the script exits.
- **Nothing serves until a cutover says so.** Each environment moves on its own change of the web app's
  `SANDBOX_URL`, and rolls back by changing it back.
- **Two traps.** (1) The E2B host's sandbox firewall is applied by an SSM association; until it shows
  **Success**, the host has no firewall and must not serve. (2) The custodial keys decrypt every person's files and there is no escrow: never
  delete an old key until a listing counts zero objects on it, and a rewrap cannot move a key between regions.

## Who does what

| Who | Does |
|---|---|
| Administrator | the decisions below, every step script, the rewrap caller's permission set (step 6) |
| A second administrator | break-glass access; approves any grant on user data |
| Production engineer (operating role, no IAM) | GitHub environment variables, the deployment's secrets store, every `deploy.sh` run, cutovers, the rewrap |
| DNS admin for the service names | certificate validation CNAMEs and the two service CNAMEs, per environment |
| The owner of any existing custodial key | the temporary decrypt grants on that key (step 6) |

## Decide these first

Each has a default; the packet assumes it unless you say otherwise.

1. **Account layout.** Default: two workload accounts (non-production, production), a keys account and a backup
   account, all members of your organization. Within one environment the E2B host, the agent host, the CI roles and
   the state bucket must share one account and region: the agent peers to the E2B VPC with `auto_accept`, which works
   within one account only (`sandbox/deploy/aws/agent/network.tf`). The keys must not share an account with the
   workloads or the backups: an admin there can rewrite a key's policy to decrypt, and the backups hold the wrapped
   per-person keys. If you cannot give the backups their own account, put them in the keys account, never in a
   workload account.
2. **A hostname for the agent service**, per environment. Default: new names, so the cutover and its
   rollback are one `SANDBOX_URL` change each. Reusing live names turns the cutover into a DNS change under TTL.
3. **The engineer's operating role** (Appendix A). Default: the scoped policy there, which is root on the agent and
   backup hosts but cannot read the E2B state or touch IAM.
4. **Custodial keys:** which deployments need a key (a stack each in `custodial-kms/deploy/aws`), the new key-id
   labels, and, if a deployment already has a key elsewhere, which region it is in (step 6).
5. **The repository the CI roles trust.** Default: this one, by its immutable OIDC subject (step 1). A fork passes
   its own subject and workflow path.
6. **Organization guardrails.** Every root takes `extra_tags`. Every root that creates roles takes
   `permissions_boundary_arn` and `iam_path`, except the E2B root: the pinned E2B module creates its host role and
   instance profile with no permissions boundary and the default path `/`, and takes no variable for either. Its role
   is named after the stack, `alpha-e2b` for develop and `alpha-e2b-production` for production (`<name_prefix>` and
   `<name_prefix>-<stack>` if you change the prefix). If an organization policy requires a boundary or a path on
   `iam:CreateRole`, ask its owner now for an exemption for roles named `alpha-e2b*` in the two workload accounts,
   or step 2 fails at its first apply. The step scripts pass extra arguments through to `tofu plan`, so add the
   other roots' boundary and path there.
7. **Object Lock on the backup bucket** (step 5). Default: on, governance mode, 30 days (step 5's
   `object_lock_days=30`; `0` leaves it off). It can only be turned on
   at the bucket's first apply, and once on it can never be turned off for that bucket: only a new bucket drops it.
   Governance mode lets an admin who holds `s3:BypassGovernanceRetention` still delete a snapshot early.

## Before you start

- **Linux with GNU coreutils and bash 4.4 or newer**, which is what the packet is rehearsed on. A Mac's stock bash
  3.2 and BSD `date` and `base64` run the step scripts too, and CI checks that without AWS, but the applies
  themselves have been rehearsed on Linux only.
- **OpenTofu 1.13.x.** The scripts refuse any other version, and Terraform is not supported: the committed lock
  files are OpenTofu's. Also AWS CLI v2 with the Session Manager plugin, `python3`, `git`, `gh` (step 1), `jq` and
  `curl` (step 7), and a clone of this repository at `main`'s tip. The deploys also need `doppler`.
- **Quotas.** File these first; `tofu plan` does not check them. The non-production account launches about 10
  On-Demand Standard vCPU (`m8i.xlarge`, `c7i.xlarge`, `c7i.large`), the production account about 10 (`m8i.xlarge`,
  `c7i.xlarge`, `c7i.large`), the backup host 2 (`t4g.micro`) and step 7's host 2 (`t4g.small`). Each E2B stack takes
  one Elastic IP. A new account's defaults (quota `L-1216C47A` for vCPU, `L-0263D0A3` for Elastic IPs) can be lower.
- **Workspaces.** Each root keeps one workspace per stack. In the E2B, CI-role and agent roots (steps 1 to 3)
  `default` is `develop` and `production` is `production`; the backup root uses `production` (step 5), the keys
  root `default` for `preview` and `prd` for production (step 6), and the web root `default` for `web` (step 7).
  Each refuses an apply whose `stack` disagrees with its workspace. The scripts select the right one.
- **Never write a `*_override.tf` file inside the checkout**: it trips the deploy scripts' clean-tree check.
- **Commands.** Each step's commands run in one terminal, in the order shown, starting at the root of the clone; a
  later block of the same step relies on what an earlier one exported. Other people's commands (the engineer's
  deploys) run in their own terminal, also from the root.
- **Placeholders:** `<admin-profile>` (your admin profile for the target account), `<region>` (default
  `eu-central-1`), `<state-bucket>`, `<agent-host>` (the agent's public name),
  `<owner>/<repo>` (this repository), `<guardrail-args>` (your organization's `-var permissions_boundary_arn=<arn>`
  and `-var iam_path=<path>` if it requires them, Decide these first item 6, or nothing). Others are named where they
  are used.

## The checklist

"Wait" marks a step that blocks on someone else. Rows 2 to 6 run in the non-production account with `STACK=develop`,
then again in the production account with `STACK=production` (row 8).

| # | Who | What | Done when | Hand back |
|---|---|---|---|---|
| 1 | admin | Decisions above, quota requests | each has an answer; quotas approved | — |
| 2 | admin | Step 0: identity, state, baseline | both scripts print `ok` or `skip` for every item | state bucket name |
| 3 | admin | Step 1: CI roles | `No changes.` on a re-run | two role ARNs |
| 4 | admin | Step 2: E2B host, template, image | association **Success**, contract suite green, image id recorded | instance id, image id |
| 5 | admin, wait: DNS admin | Step 3: agent host | certificate issued, apply complete | validation record, load balancer name |
| 6 | engineer | Develop cutover | `/healthz` on the agent's name, URL changed | — |
| 7 | engineer | A day's watch | agent tasks complete | — |
| 8 | admin, engineer | Step 4: rows 2 to 7 in the production account | as rows 2 to 7 | as rows 2 to 5 |
| 9 | admin | Step 5: backups | one run verified | — |
| 10 | admin, wait: key owner | Step 6: custodial keys and overlap grants | dry-run checks pass | role and key ARNs |
| 11 | engineer | Rewrap: dry run, one owner, then all | zero objects on each old kid | — |
| 12 | admin, then engineer | Step 7 (optional): the web app | `release` reports healthy | two outputs |
| 13 | admin, then engineer | Step 8: Currentbot, in the production account | `release` reports healthy | instance and role |

## Step 0. Account baseline

In each workload account.

1. **Identity, by hand.** Root user: hardware MFA, no access keys, a group mailbox, and root access centralized by the
   organization where it can be. Admins and the engineer sign in through IAM Identity Center with MFA. Write down a
   break-glass procedure: who can sign in as root, and how both admins hear about it.
2. **State:**

   ```sh step0-state
   AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> ADMIN_ROLE_PATTERNS='<admin-role-patterns>' \
     deploy/aws/standup/step0-state.sh
   ```

   It creates, or confirms, the state bucket (versioned, public access blocked, encrypted under `alias/tofu-state`,
   noncurrent versions expire after 90 days, non-TLS denied), that KMS key, which the E2B root also encrypts its state
   and plans with, and the Auto Scaling service-linked role (without it, step 2's first launch can fail with "Authentication
   Failure. Launching EC2 instance failed."). The bucket policy denies `s3:GetObject` on the E2B state to everyone
   but `<admin-role-patterns>`: role ARNs, exact or `ArnLike`, space-separated, each of which must match a role in
   the account now. Name an Identity Center role by pattern, since its ARN changes when the permission set is
   reprovisioned: `arn:aws:iam::<account>:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_<set>_*`, where
   `<account>` is this account's 12-digit id and `<set>` your admin permission set's name, as `aws iam list-roles
   --path-prefix /aws-reserved/sso.amazonaws.com/ --query 'Roles[].Arn'` lists them. Every root locks with an S3
   lockfile, so no DynamoDB table is needed.
3. **Baseline:**

   ```sh step0-baseline
   AWS_PROFILE=<admin-profile> deploy/aws/standup/step0-baseline.sh
   ```

   It adds a multi-region trail
   (`account-trail`, log file validation, its own bucket), GuardDuty, an IAM Access Analyzer analyzer and a Cost
   Anomaly Detection monitor. The trail and GuardDuty are skipped when the organization already supplies them (an
   organization trail, a delegated GuardDuty administrator). The analyzer is skipped only when one exists in this
   account: an organization analyzer lives in its delegated administrator's account, so a member account still
   gets its own account analyzer, which is harmless. It refuses to run in the management account. The cost monitor
   is the last item and calls Cost Explorer in `us-east-1`; in a member account the organization has not given
   Cost Explorer access, or one opened within the last day, that call fails after everything else is in place. Ask
   the management account's owner to enable it for members, and re-run the script. Every
   unwrap of a person's file key is a KMS `Decrypt` that the trail records with the person's id, so give the trail an
   explicit retention and list it in the processing record. Budgets are your own practice; nothing here creates one.
   The trail bucket is named `cloudtrail-<account id>-<Region>-<random>`: S3 can keep a deleted bucket's name
   unavailable for over a day (one deleted 25.6 hours earlier still answered `BucketAlreadyExists`), so a fixed
   name would fail the next stand-up in an account that ever deleted its trail bucket. A re-run finds the bucket
   again from the trail, or from the one bucket with that prefix; with more than one and no trail, it stops and
   names them. `TRAIL_BUCKET` names the bucket explicitly.

In the keys and backup accounts, do items 1, 2 and 3: each holds its own state (steps 5 and 6), so each needs its
own state bucket. `ADMIN_ROLE_PATTERNS` there names your admin role in that account.

**Send back:** the bucket name. A workload account's becomes `AGENT_AWS_STATE_BUCKET` in its GitHub environment.

## Step 1. CI roles

`sandbox/deploy/aws/e2b/ci-role`, its own root and state, so destroying an E2B host's workspace never takes the
roles with it. Get the repository's immutable OIDC subject prefix first; it prints one line, `<subject>`:

```sh step1-subject
gh api repos/<owner>/<repo> --jq '"repo:\(.owner.login)@\(.owner.id)/\(.name)@\(.id)"'
```

```sh step1-ci-roles
AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> STACK=<stack> ALPHA_SUBJECT='<subject>' \
  deploy/aws/standup/step1-ci-roles.sh <guardrail-args>
```

`<stack>` is `develop` here and `production` in step 4.

The script passes `stacks=["<stack>"]`, so each account holds only its own environment's two roles: the template
role `alpha-e2b-ci-<stack>` and the deploy role `alpha-agent-deploy-<stack>`. It uses the account's GitHub OIDC
provider when one exists and creates it otherwise. A fork also passes
`-var 'alpha={subject_prefix="...",workflow="<owner>/<repo>/.github/workflows/agent-service-deploy.yml"}'`.

Each role trusts `.github/workflows/agent-service-deploy.yml` in this repository, matched by the immutable subject,
only from a job that names the role's GitHub environment: `agent-develop` for develop (from `main`), `production` for
production (from `main` or a `v*` tag). A `pull_request` run names no environment and never matches.

**Production's gate.** The `production` environment has no required reviewer. It should admit only `v*` tags, and
creating a `v*` tag should be restricted by a ruleset, so a tag cut from reviewed `main` is the gate. The production
role's trust also admits `main` (Appendix A, row 3): what keeps a run from `main` out is the environment's own rule.
You do not own these settings, so read them before the production apply:

```sh step1-gate
gh api repos/<owner>/<repo>/rulesets --jq '.[] | select(.target == "tag") | .id' | while read -r id; do
  gh api repos/<owner>/<repo>/rulesets/$id --jq '{include: .conditions.ref_name.include, rules: [.rules[].type]}'
done
gh api repos/<owner>/<repo>/environments/production/deployment-branch-policies --jq '.branch_policies[] | {type, name}'
```

The rulesets must include one whose `include` lists `refs/tags/v*` and whose `rules` list `creation`; the last
command must print exactly one line, `{"name":"v*","type":"tag"}`. If either is missing, stop before the production
apply and send the output to the engineer, who has the repository's admins add them; apply once they are there.

**Send back** the two outputs. The engineer sets them in the environment, with `gh variable set <name> --env <env>`:

| Value | Variable in `agent-develop` | Variable in `production` |
|---|---|---|
| `role_arns` | `E2B_CI_ROLE_ARN_DEVELOP` | `E2B_CI_ROLE_ARN_PRODUCTION` |
| `agent_role_arns` | `AGENT_AWS_DEPLOY_ROLE_ARN_DEVELOP` | `AGENT_AWS_DEPLOY_ROLE_ARN_PRODUCTION` |
| step 0's bucket | `AGENT_AWS_STATE_BUCKET` | `AGENT_AWS_STATE_BUCKET` |
| the E2B host group | `E2B_HOST_GROUP_DEVELOP=alpha-e2b` | `E2B_HOST_GROUP_PRODUCTION=alpha-e2b-production` |

Each environment also needs a read-only secrets-store token for its stack's config (`DOPPLER_TOKEN_AGENT_SERVICE_STG`
or `_PRD`). If the environment already deploys a stack somewhere else, change its variables at that environment's
cutover, not before.

## Step 2. The E2B sandbox host

`sandbox/deploy/aws/e2b`: one VM running the whole E2B runtime (the pinned `e2b-dev/infra` `embed/` module,
Firecracker microVMs, one per conversation), plus a DNS firewall, egress logs and a snapshot clean-up timer. No port
faces the internet; the agent reaches it over VPC peering from step 3. Its README has the detail.

```sh step2-host
AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> STACK=<stack> deploy/aws/standup/step2-e2b-host.sh
```

It first waits for this checkout's sandbox image, the one the host builds its sandbox template from, signed by the
`sandbox image` workflow on main, and prints `sandbox image: <image>@sha256:<digest>`. Then it prints
`instance: <instance-id>`. Take no `<guardrail-args>` here: the E2B root has no boundary or path variable
(Decide these first, item 6). `STACK=production` reads `production.tfvars` (a larger host). Embed mints the team key, and the apply writes it to the
SSM SecureString `/<stack name>/team-api-key` (`alpha-e2b` for develop, `alpha-e2b-production` for production),
where the agent deploy reads it. The key never passes through anyone's shell or the secrets store.

The egress-log bucket `<stack name>-egress-logs-<account>` holds the names sandboxes looked up for 30 days; list it
in the processing record.

After the apply, in order:

1. **Check the host.** The script waits for the `<stack name>-host-config` association and prints its status; it
   must be **Success**. That association applies the sandbox firewall, a persistent capped journal, and
   `OOMScoreAdjust` for journald and the SSM agent, and builds the sandbox template from the printed image after
   checking its signature. It runs again every 30 minutes. A new host's first run can come back Failed without
   starting (Undeliverable); the script then waits for the next scheduled run, up to 40 minutes. On the host (the
   printed session command), `sudo iptables -S POTLUCK_IMDS` must list the rules.
2. **Check the sandbox template:**

   ```sh step2-template
   sandbox/deploy/e2b-template/build-on-host.sh <instance-id> <admin-profile>
   ```

   It must print `template sandbox is already` and the printed image's digest. On a host whose association has not
   built it yet, it builds the template itself, after waiting up to 30 minutes for E2B's API on the host.

3. **Run the contract suite:**

   ```sh step2-contract
   sandbox/deploy/e2b-template/run-contract-on-host.sh <instance-id> <admin-profile>
   ```

**Send back:** the instance id and the sandbox image line.

## Step 3. The agent service

`sandbox/deploy/aws/agent`: the agent service on one EC2 instance in its own VPC peered to step 2's, behind a
load balancer with one ACM certificate for its name. Its README has the diagram,
sizing and cost. It plans only after step 2 exists: it looks up the E2B VPC and host by their `Name` tag.

```sh step3-cert
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> STACK=<stack> \
  AGENT_HOST=<agent-host>
deploy/aws/standup/step3-agent-pair.sh cert <guardrail-args>
```

It prints the validation CNAME. Wait: the DNS admin adds it. Then:

```sh step3-apply
deploy/aws/standup/step3-agent-pair.sh apply <guardrail-args>
```

It waits up to 30 minutes for the certificate, then prints the load balancer name; the DNS admin CNAMEs the agent's
name to it. If it times out, add the record and run it again. The root adds one route and two security-group rules on the E2B side, admitting the agent
on 3000 and 3002; if the E2B host is replaced, re-apply this root.

Then the engineer deploys: the deploy workflow on the environment (`target` `preview` or `production`), or by hand,
with `<engineer-profile>` their operating role in this account and `<config>` the stack's secrets-store config:

```sh step3-deploy
AWS_PROFILE=<engineer-profile> STACK=<stack> DOPPLER_CONFIG=<config> sandbox/deploy/aws/agent/deploy.sh
```

It deploys the checkout's own commit, which must be on `main`'s history, unless `AGENT_DEPLOY_REF` names a
release tag, and reads the E2B team key from step 2's parameter.

**Send back:** the validation record (after `cert`) and the load balancer name (after `apply`).

## Step 4. The production account

Steps 0 to 3 again, in the production account, with `STACK=production`, its own state bucket, and the production
hostnames. Then the engineer runs the production cutover.

## Step 5. The file backup

`storage-backup/deploy/aws`, in the backup account: a versioned snapshot bucket with 30-day expiry and
`prevent_destroy`, whose policy lets no one replace a snapshot, and one `t4g.micro` host whose daily timer runs the
copy. Only production is stood up: `<backup-stack>` is `production` (a rehearsal uses `rehearsal`, which copies the
preview store's test files and no person's). There is no step script; plan and apply by hand from `main`'s tip, with
`<backup-profile>` your admin profile in the backup account and `<backup-state-bucket>` that account's state bucket:

```sh step5-backup
export AWS_PROFILE=<backup-profile>
PLAN_DIR=$(mktemp -d) && chmod 700 "$PLAN_DIR"
tofu -chdir=storage-backup/deploy/aws init -reconfigure \
  -backend-config=bucket=<backup-state-bucket> -backend-config=region=<region>
tofu -chdir=storage-backup/deploy/aws workspace select -or-create <backup-stack>
tofu -chdir=storage-backup/deploy/aws plan -out="$PLAN_DIR/backup.tfplan" -var stack=<backup-stack> \
  -var region=<region> -var object_lock_days=30 <guardrail-args>
tofu -chdir=storage-backup/deploy/aws apply "$PLAN_DIR/backup.tfplan"
rm -rf "$PLAN_DIR"
```

Read the plan before the apply; `apply` runs only that saved plan.

The job writes with the host's instance role, which may only `PutObject` under `snapshots/`, so there is no access
key. Every PUT carries `If-None-Match: *` and the bucket refuses one without it, so a leaked credential can add files
but cannot overwrite a snapshot. `object_lock_days=30` turns on S3 Object Lock in governance mode for 30 days, the
same as the 30-day expiry, so no snapshot can be deleted before it expires except by an admin who passes the
governance bypass. It can only be set at the first apply, and can never be removed from the bucket (Decide these
first, item 7). A snapshot is gone about 37 days after it is written, not 30: it expires as the current version at
30 days, then stays 7 more as a noncurrent version. Put 37 days in the processing record. The engineer then deploys
the job with `<backup-engineer-profile>`, their role in the backup account, and `<backup-config>`, the job's
secrets-store config (`prd` for production), then starts one run now and checks it landed a snapshot (its README):

```sh step5-deploy
export AWS_PROFILE=<backup-engineer-profile> STACK=<backup-stack> DOPPLER_CONFIG=<backup-config>
storage-backup/deploy/aws/deploy.sh
storage-backup/deploy/aws/deploy.sh --run-now
```

## Step 6. The custodial KMS keys

The custodial keys wrap each person's file-encryption key; the web app unwraps one with a KMS `Decrypt` when that
person opens a file. A "kid" is the label the app uses for a key in `CUSTODIAL_MASTER_KMS_KEYS`. A "rewrap"
re-encrypts every wrapped key from an old key to a new one.

`custodial-kms/deploy/aws` makes each deployment's key, its role (assumed by the web app's Vercel deployments through
OIDC), and an alarm. One stack per deployment, in the keys account, against the keys account's own state bucket
(step 0). `<keys-profile>` is your admin profile there, `<keys-state-bucket>` its bucket, and `<keys-state-region>`
the region step 0 made that bucket in. Every stack names that same region for its state, whatever its own
`<region>`: a stack whose key sits in another region (preview in `us-west-2`, say) fails `init` with a
`PermanentRedirect` if it names its own region instead.

Each stack keeps its variables in one file outside the checkout, `<keys-vars>/<kms-stack>.tfvars`, where
`<keys-vars>` is a directory only you can read. Every plan reads that file, so a later apply (the overlap below,
step 7's grant) adds a line to it and keeps what earlier applies set: a plan given a variable on its command line
instead would drop the others. Write it once per stack:

```sh step6-vars
mkdir -p <keys-vars> && chmod 700 <keys-vars>
cat > <keys-vars>/<kms-stack>.tfvars <<'EOF'
stack                = "<kms-stack>"
region               = "<region>"
vercel_team          = "<vercel-team>"
vercel_projects      = <vercel-projects>
vercel_environment   = "<vercel-environment>"
alarm_email          = "<alarm-email>"
create_oidc_provider = <create-oidc-provider>
EOF
```

Then plan and apply it, from `main`'s tip. Run this again, unchanged, after each later edit to the file:

```sh step6-apply
PLAN_DIR=$(mktemp -d) && chmod 700 "$PLAN_DIR"
AWS_PROFILE=<keys-profile> tofu -chdir=custodial-kms/deploy/aws init -reconfigure \
  -backend-config=bucket=<keys-state-bucket> -backend-config=region=<keys-state-region>
AWS_PROFILE=<keys-profile> tofu -chdir=custodial-kms/deploy/aws workspace select -or-create <kms-workspace>
AWS_PROFILE=<keys-profile> tofu -chdir=custodial-kms/deploy/aws plan -out="$PLAN_DIR/keys.tfplan" \
  -var-file=<keys-vars>/<kms-stack>.tfvars <guardrail-args>
AWS_PROFILE=<keys-profile> tofu -chdir=custodial-kms/deploy/aws apply "$PLAN_DIR/keys.tfplan"
rm -rf "$PLAN_DIR"
```

Read the plan before the apply: a first apply adds the key, its alias, the role and the alarm's rule and topic (and
the Vercel provider in the first stack), and changes or destroys nothing. `apply` runs only that saved plan. The stacks:

1. **Preview:** `<kms-workspace>` `default`, `<kms-stack>` `preview`, `<vercel-environment>` `preview`.
2. **Production:** `<kms-workspace>` `prd`, `<kms-stack>` `prd`, `<vercel-environment>` `production`.
3. **Each other instance** that needs a key: a workspace and stack of its own name.

`<create-oidc-provider>` is `true` for the first stack in the account, which creates the Vercel provider, and `false`
for every later one, which reads it.
4. **Check** each alarm once (below) before any file is sealed under the new key.

The engineer sends you `<vercel-team>` (the Vercel team's slug) and `<vercel-projects>`, the Vercel projects that
serve the deployment as a list, `["<project>", ...]`. `<alarm-email>` is a mailbox your
security contacts read; its owner confirms the subscription from the first email.

**Checking an alarm.** Schedule the new key's deletion, then at once cancel it and enable the key again: a cancelled
key comes back **disabled**, and a disabled key fails every seal and open until `enable-key` runs. `<key-arn>` is the
apply's `key_arn` output. The last command must print `Enabled`:

```sh step6-alarm
AWS_PROFILE=<keys-profile> aws kms schedule-key-deletion --no-cli-pager --region <region> --key-id <key-arn> \
  --pending-window-in-days 7
AWS_PROFILE=<keys-profile> aws kms cancel-key-deletion --no-cli-pager --region <region> --key-id <key-arn>
AWS_PROFILE=<keys-profile> aws kms enable-key --no-cli-pager --region <region> --key-id <key-arn>
AWS_PROFILE=<keys-profile> aws kms describe-key --no-cli-pager --region <region> --key-id <key-arn> \
  --query KeyMetadata.KeyState --output text
```

The email should arrive for the schedule. If your organization's guardrails deny `kms:ScheduleKeyDeletion`, use
`aws kms disable-key` then `aws kms enable-key` instead, which the alarm also reports.

Keys have rotation off: the rewrap onto a new key is the rotation. Each apply prints `key_arn` and `role_arn`. Two
entries in `CUSTODIAL_MASTER_KMS_KEYS` cannot share a kid, so give each new key a new one, such as
`prd-<year>-<month>`. **Send back** each role ARN, key ARN and kid.

**Moving from an existing key.** Set up the overlap before the engineer switches the deployment to the new role, or
every file still wrapped under the old key stops opening. Cross-account KMS access needs both the key policy and an
identity policy:

- **On the new stack** (you): add the old key and the rewrap caller to the stack's file, then run `step6-apply`
  again. `<old-key-arn>` is the old key's ARN. `<rewrap-caller-arn>` is the engineer's principal in the keys account:
  the role that the engineer's permission set for the keys account creates there,
  `arn:aws:iam::<keys account>:role/aws-reserved/sso.amazonaws.com/<region>/AWSReservedSSO_<set>_<suffix>`, exactly
  (a key policy takes no wildcard), as `aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/` in the
  keys account shows it. Reprovisioning the set changes that ARN; edit the line and apply again if it does.

  ```sh step6-overlap
  cat >> <keys-vars>/<kms-stack>.tfvars <<'EOF'
  previous_key_arns     = ["<old-key-arn>"]
  rewrap_principal_arns = ["<rewrap-caller-arn>"]
  EOF
  ```

- **On the old key** (its owner): a key-policy statement allowing the new role `kms:Decrypt` and `kms:ReEncryptFrom`,
  and the rewrap caller `kms:ReEncryptFrom`.
- **On the rewrap caller** (you): an identity policy on the caller's permission set allowing `kms:ReEncryptFrom` on
  the old key ARN. Without it KMS refuses with `AccessDeniedException ... because no identity-based policy allows the
  kms:ReEncryptFrom action`.

`ReEncrypt` cannot cross regions: the old key must be in the new stack's `region`. Before the rewrap, as the rewrap
caller, make one authorization-only call per old kid, with `<rewrap-profile>` the caller's profile, `<blob-file>` any
key object's blob under the old kid, base64-decoded into a file, and `<owner-id>` that object's owner id:

```sh step6-dry-run
AWS_PROFILE=<rewrap-profile> aws kms re-encrypt --no-cli-pager --region <region> --dry-run --dry-run-modifiers IGNORE_CIPHERTEXT \
  --ciphertext-blob fileb://<blob-file> --source-key-id <old-key-arn> --destination-key-id <key-arn> \
  --source-encryption-context alpha-custodial-owner=users:<owner-id> \
  --destination-encryption-context alpha-custodial-owner=users:<owner-id>
```

`DryRunOperationException` ("the request would have succeeded") means the grants are right. The engineer then runs the
rewrap from `web/`, with the deployment's env loaded (`CUSTODIAL_MASTER_KMS_KEYS` naming both kids, and its file store)
and `AWS_PROFILE` set to the rewrap caller: `pnpm rewrap:custodial-kms --from <old kid> --to <new kid>` counts what it
would move and writes nothing, and the same command with `--apply` moves it. It touches only the small per-owner key
objects, through KMS `ReEncrypt`, keeps each old copy under `_rewrap/<old kid>/`, prints counts only, and is safe to
rerun. Remove the overlap grants and schedule the old key's deletion only after a dry run reports nothing still on the
old kid.

Each key's policy lets the account administer the key but not decrypt, and lets the role use it only under the app's
encryption context. An admin in the keys account can still rewrite that policy, so keep the account free of anything
but these keys and roles; the alarm emails `alarm_email` on `ScheduleKeyDeletion`, `DisableKey`, `PutKeyPolicy` and
`CreateGrant`.

## Step 7. The web app (optional)

The web app from its published image on one EC2 host (`deploy/aws`, whose README has the diagram, inputs and cost).
It needs nothing from steps 1 to 6 except the custodial key grant. The script refuses a checkout whose commit is
not on `main`'s history.

Off Vercel the app's KMS client uses the host's instance role, and the custodial key is in the keys account, so both
sides need a grant before the host serves, or sealed files stop opening. The apply grants the host role's side,
with `<key-arn>` step 6's key for this deployment and `<web-args>` either nothing or `-var database=external -var
files=external` to keep the database and files where the deployment's config has them. It prints `host_role_arn`:

```sh step7-apply
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
deploy/aws/standup/step7-web-app.sh apply -var 'custodial_key_arns=["<key-arn>"]' <web-args> <guardrail-args>
```

Then grant the key policy's side: in the keys account, add the role to the key's stack file and run `step6-apply`
for that stack again. Both grants are the same four calls, under the same encryption-context condition, as the
Vercel role's.

```sh step7-grant
cat >> <keys-vars>/<kms-stack>.tfvars <<'EOF'
app_principal_arns = ["<host-role-arn>"]
EOF
```

The engineer, who holds the values, then fills the host's config from the deployment's secrets store and releases.
That config must already name step 6's key: `CUSTODIAL_MASTER_KMS_KEYS` as `{"<kid>": "<key-arn>"}` and
`CUSTODIAL_MASTER_ACTIVE` as that `<kid>`, or new files are sealed to whatever key the config named before.
`env` writes the values to the Secrets Manager secret `alpha-web/env` and prints names only; `release` pulls the image
by digest and waits for `/healthcheck`:

```sh step7-release
export AWS_PROFILE=<engineer-profile> STATE_BUCKET=<state-bucket>
DOPPLER_PROJECT=<web-project> DOPPLER_CONFIG=<web-config> deploy/aws/standup/step7-web-app.sh env
deploy/aws/standup/step7-web-app.sh release
deploy/aws/standup/step7-web-app.sh smoke
```

With `KEYS=all`, `env` moves a deployment's whole config; never point that at a production config from a rehearsal
or from CI. The host has no inbound rule, and serving the public needs a TLS endpoint the root does not build yet.
The agent service stays where step 3 put it, reached through `SANDBOX_URL`.

**Send back:** the `instance_id` and `host_role_arn` outputs.

## Step 8. Currentbot

Currentbot, the team's Slack intake agent: its `prd` bot on one small EC2 host in the production account
(`deploy/aws/currentbot`; its `dev` bot, on a host of its own, belongs to the development account). Its
README is the one page to review: what it can reach, what it stores and who can read it. It needs nothing from
steps 1 to 7. If Currentbot is all you are standing up, follow `deploy/aws/currentbot/PACKET.md` instead: it is the
whole job in order, with every role and grant. Slack's Socket Mode means nothing connects in: there is no load balancer, DNS name or certificate, and
its security group has no inbound rule and lets out HTTPS alone.

```sh step8-apply
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
deploy/aws/standup/step8-currentbot.sh apply <guardrail-args>
```

It prints, for `prd`, the instance, its role, its data volume and the fourteen parameters the host reads, names only. The root
creates no parameter, so no secret is ever in its state; it refuses a plan that would put one there. A re-run prints
`No changes.`

Then the engineer writes the bot's secrets, one named key at a time from the secrets store (never a whole config),
and releases the image the bot's own CI built and signed on main, by digest. `release.sh` refuses it unless `cosign verify`
finds that workflow's signature (`deploy/aws/currentbot/README.md`, Releasing):

```sh step8-release
export AWS_PROFILE=<engineer-profile>
<currentbot-source> deploy/aws/currentbot/release.sh --env prd secrets
IMAGE=<currentbot-image-digest> deploy/aws/currentbot/release.sh --env prd release
```

`<currentbot-source>` is `DOPPLER_PROJECT=<bot-project> DOPPLER_CONFIG=<bot-config>`. `release` ends with
`health check: healthy`. With `PLACEHOLDER=1` in its place, which a rehearsal uses, it ends with `health check:
unhealthy: Slack is not connected` and exit 4: the host, the volume and the health check work, and Slack refuses the
tokens.

**Send back:** the instance and host role lines.

**Taking it down.** One destroy removes everything the stack made except each environment's data volume, which holds
the bot's sessions and ledger and has `prevent_destroy`. The destroy takes it out of state first and leaves it in the
account, detached, with its snapshots; declined at the prompt, it goes back into state and nothing changed:

```sh step8-destroy
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
deploy/aws/standup/step8-currentbot.sh destroy <guardrail-args>
```

It ends with a `kept:` line per volume and `state lists 0 resources`. Deleting a kept volume is its own step, after any
snapshot you want, and names the volume. It refuses one that a state still holds, one not tagged `project=currentbot`
and one still attached:

```sh step8-delete-volume
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
deploy/aws/standup/step8-currentbot.sh delete-volume --volume <volume-id>
```

The bot's parameters were never in state, so the destroy leaves them too. This deletes every one under
`/currentbot-prd/`, and refuses while `prd` is still in state or its host is still in the
account:

```sh step8-delete-parameters
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
deploy/aws/standup/step8-currentbot.sh delete-parameters --env prd
```

## Cutover and rollback

Per environment, develop first. Each environment's E2B host and agent host move together.

1. Steps 2 and 3 are applied in the environment's account and the engineer has deployed the agent host.
2. Smoke: `/healthz` on the new agent name, then `sandbox/scripts/verify-deploy.sh` (agent README, "First deploy
   checklist"), which runs a real task through the sandbox.
3. Change, in one sitting: the web app's `SANDBOX_URL` in the deployment's secrets store to
   `https://<agent-host>`, and the environment's GitHub variables (step 1's table).
4. Watch a day: agent tasks complete, the contract suite stays green.
5. **Rollback:** set `SANDBOX_URL` and the variables back. The previous agent service is untouched and keeps
   its own team key.

The new agent's `/data` volume starts empty: task history on a previous host does not move.

### An existing installation

The packet's names default to `alpha-e2b` (hosts, CI roles) and `alpha-agent-deploy` (deploy roles). An
installation whose stacks were built under other names keeps them: set `E2B_NAME_PREFIX` and `DEPLOY_ROLE_PREFIX`
for the step scripts, or pass `name_prefix` to `sandbox/deploy/aws/e2b` and `e2b_name_prefix` and
`deploy_role_prefix` to `ci-role/`. Before the first apply against live state, read the plan: it must replace and
destroy nothing. A replaced host mints a new team key, and a replaced role changes the ARN the GitHub variables name.

## Accepted exceptions

Security Hub will report these. Each is a decision in the code:

- **Public IPv4 on the hosts, no NAT gateway** (EC2.9, EC2.15). The agent, backup and web subnets assign
  public addresses and the E2B host has an Elastic IP. The address carries outbound traffic only: the agent host's
  security groups admit the internet only through the load balancer, the backup and web hosts have no inbound rule,
  and the E2B host's API and sandbox ports admit only the agent instance.
- **No VPC flow logs on the agent and backup VPCs** (EC2.6). The E2B VPC has them, with Resolver query logs, as the
  record of every destination the host contacts.
- **The load balancer has no access logs or deletion protection.** It is rebuilt from code in one apply.
- **Custodial keys have rotation off** (KMS.4). The rewrap onto a new key is the rotation (step 6).
- **The CI roles may run `AWS-RunShellScript`.** SSM Run Command cannot scope that document by command, so the grants
  are scoped by the target hosts' tags (`project`, `backend`, `stack`, `Name`), which the engineer's role may not
  change.

## Appendix A. Every IAM role, OIDC provider and grant

Read from the `.tf` files and `.github/workflows/agent-service-deploy.yml`. `<subject>` is `ALPHA_SUBJECT`;
`<workflow>` is the deploy workflow's path in this repository.

| # | Kind | Name | Root | Trusted by | Grants | Used by |
|---|---|---|---|---|---|---|
| 1 | OIDC provider | `token.actions.githubusercontent.com`, audience `sts.amazonaws.com` | `e2b/ci-role` (or existing) | — | — | rows 3, 4 |
| 2 | OIDC provider | `oidc.vercel.com/<vercel-team>`, team issuer mode | `custodial-kms` (`create_oidc_provider`) | — | — | row 9 |
| 3 | Role | `alpha-e2b-ci-<stack>` (2 h sessions) | `e2b/ci-role` | row 1; `sub` `<subject>:environment:<env>`; `job_workflow_ref` `<workflow>@refs/heads/main` (production also `@refs/tags/v*`) | `ssm:SendCommand` on `AWS-RunShellScript` and instances tagged `project=agent-sandbox`, `backend=e2b`, `Name` the stack's hosts; `ssm:GetCommandInvocation`; `autoscaling:DescribeAutoScalingGroups` | template build and contract suite |
| 4 | Role | `alpha-agent-deploy-<stack>` (1 h) | `e2b/ci-role` | as row 3 | `s3:ListBucket` on the state bucket; `s3:GetObject` on the stack's agent state; `s3:PutObject` on `potluck-agent-<stack>-source-<account>/src/*`; `ssm:PutParameter` on `/potluck-agent-<stack>/agent/env`; `ssm:GetParameter` on the stack's E2B team-key parameters; `kms:Encrypt`, `Decrypt`, `GenerateDataKey` via S3 and SSM only; `ssm:SendCommand` on `AWS-RunShellScript` and instances tagged `project=agent-service`, `stack=<stack>`; `ssm:GetCommandInvocation` | the deploy job |
| 5 | Role and instance profile | `alpha-e2b`, `alpha-e2b-production` | `e2b` (the embed module) | `ec2.amazonaws.com` | its own config objects, its own Elastic IP, the SSM agent, health reports to its group | the E2B host |
| 6 | Role and instance profile | `potluck-agent-<stack>-agent` | `agent` | `ec2.amazonaws.com` | the SSM agent; `ssm:GetParameter` on its env parameter; `kms:Decrypt` via SSM; `s3:GetObject` on its source bucket's `src/*` | the agent host |
| 7 | Role and instance profile | `potluck-storage-backup-production` | `storage-backup` | `ec2.amazonaws.com` | the SSM agent; its env parameter; `s3:GetObject` on its source; `s3:PutObject` on `snapshots/*`, no list, read or delete | the backup host |
| 8 | Bucket policy statement | `SnapshotsAreWriteOnce` | `storage-backup` | every principal | denies `s3:PutObject` on `snapshots/*` without `If-None-Match` | the backup bucket |
| 9 | Role | `<name_prefix>-custodial-kms-<stack>` (1 h) | `custodial-kms` | row 2, the deployment's projects and environment | `kms:Encrypt`, `Decrypt`, `ReEncryptFrom`, `ReEncryptTo` on its own key, under the app's encryption context | the web app's KMS client |
| 10 | Grants (temporary) | `previous_key_arns`, `rewrap_principal_arns`, statements on the old key, the caller's identity policy | `custodial-kms`, and by hand | — | `kms:Decrypt` and `ReEncryptFrom` on the old key, `ReEncryptTo` on the new | the overlap and the rewrap (step 6) |
| 11 | Permission set | the engineer's operating role | Identity Center, by hand | — | below | deploys, rollbacks, cutovers |
| 12 | Role and instance profile | `alpha-web-host` | `deploy/aws` | `ec2.amazonaws.com` | the SSM agent; `secretsmanager:GetSecretValue` on its env secret; in its own-RDS and own-S3 modes, the database secret and its files bucket; with `custodial_key_arns`, row 9's KMS calls on those keys, which name it in `app_principal_arns` | the web host and its KMS client |
| 13 | Role and instance profile | `currentbot-<env>-host` | `currentbot` | `ec2.amazonaws.com` | the SSM agent; `ssm:GetParameter` on its own parameters; `kms:Decrypt` on its own key via SSM; `s3:GetObject` on its images; its own log streams; `cloudwatch:PutMetricData` in the `Currentbot` namespace | the Currentbot host |
| 14 | Role | `currentbot-<env>-snapshots` | `currentbot` | `dlm.amazonaws.com` | snapshot its tagged data volume; delete only the snapshots it tagged | the daily snapshot |
| 15 | Role | `currentbot-alerts-slack`, only with `slack_destination_arn` | `currentbot` | `events.amazonaws.com`, this account | `events:InvokeApiDestination` on the Slack destination | alarms to Slack |

**Row 11, the engineer's operating role**, in each workload account: `s3:ListBucket` on the state bucket and
`s3:GetObject` on the agent state (`agent/terraform.tfstate` or `env:/production/agent/terraform.tfstate`), and on
the backup state where the backups are, never the E2B state; `s3:PutObject` on the source buckets' `src/*`;
`ssm:PutParameter` on the agent and backup env parameters; `ssm:GetParameter` on `/<e2b stack name>/team-api-key`,
which `deploy.sh` reads; `ssm:SendCommand` on `AWS-RunShellScript` and on instances tagged `project=agent-service` or
the backup host, with `ssm:GetCommandInvocation`; `ssm:StartSession` on the same instances; `kms:Encrypt`,
`kms:Decrypt` and `kms:GenerateDataKey` through S3 and SSM only; read-only EC2 and Auto Scaling describes; and a deny
on `ec2:CreateTags`, `ec2:DeleteTags`, `autoscaling:CreateOrUpdateTags` and `autoscaling:DeleteTags`, because the tags
scope every `SendCommand` grant. No IAM, billing or Organizations rights. `SendCommand` and `StartSession` are root on
those hosts; grant the role knowingly. Shell access to the E2B hosts stays with the admins.
`deploy/aws/standup/engineer-policy.sh` prints this policy for one account from the roots' outputs; paste it as the
permission set's inline policy. Every resource in it names that account, and a permission set's inline policy applies
in every account the set is assigned to, so make one permission set per account (non-production, production, and
the keys account for the rewrap), each assigned to its own account only. It does not cover step 7: for `env` and
`release` there the engineer also needs `s3:ListBucket` on that account's state bucket and `s3:GetObject` on the
web state (`web/terraform.tfstate`),
`secretsmanager:PutSecretValue` on `alpha-web/env`, and `ssm:SendCommand` and `ssm:GetCommandInvocation` on the
instance tagged `project=alpha-web`; add them to that account's set, or run those two commands yourself. For step 8's
`release.sh` (Currentbot, production account), give the script `CURRENTBOT_ENVS=prd` and
`CURRENTBOT_IMAGES_BUCKETS=<images_bucket>` from the Currentbot root's outputs: it adds the bot's parameters, its images
bucket and its host to the same set. The rehearsal runs step 8's release on exactly that grant.

## Appendix B. Checking it without applying

Run any step script without a terminal and without `APPLY=1` (`... < /dev/null`): it plans, prints the plan, and exits
3 with nothing changed. `PLAN_JSON=<path>` also writes `tofu show -json` of the plan, unencrypted and with every
sensitive value in the clear. In the E2B root (step 2) a plan against existing state carries the E2B admin token
and team key, so never set `PLAN_JSON` there once the host exists; elsewhere, write it inside a directory only you
can read and delete it when the lint is done.

To lint the rendered policies, pass each `assume_role_policy`, inline `policy`, key policy and bucket policy from that
JSON to IAM Access Analyzer `validate-policy` (trust policies with
`--validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument`). Expect no `ERROR` or `SECURITY_WARNING`. Each
CI-role trust shows one `WARNING`, `SPECIFIC_GITHUB_REPO_AND_BRANCH_RECOMMENDED`: the analyzer does not parse GitHub's
immutable subject form, which names the repository by id and the environment in place of a branch.

A plan cannot see an existing GitHub OIDC provider (step 1's script checks for it), service quotas, or the host-config
association's result (step 2's script waits for it).

## Appendix C. Terms

- **E2B, Embed:** the open-source sandbox runtime; `embed/` is its single-host install, which the E2B root pins.
- **Team key, admin token:** the E2B API key the agent service uses, and the E2B runtime's own admin credential.
- **Template:** what E2B starts each conversation from, built on the host from the signed sandbox image.
- **Contract suite:** the checks that a host runs sandboxes the way the agent service expects.
- **The deployment's secrets store:** where each stack's keys live; `deploy.sh` reads it through `DOPPLER_CONFIG`.
- **Custodial key, kid, rewrap:** step 6.
