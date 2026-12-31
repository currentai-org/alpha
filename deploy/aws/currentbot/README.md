# Currentbot on AWS

Currentbot, the team's Slack intake agent, on one EC2 host per environment: Hermes with a Slack connection and a
Linear tool, in one container. Step 8 of `docs/aws-org-standup.md` applies this root; `release.sh` is the engineer's
side.

## Environments

Each environment, `dev` or `prd`, is one instance of `modules/bot`, with its own Slack app, host, role, KMS key, data
volume, image bucket and network. The environment names the bot `currentbot-<env>`: its parameters are under
`/currentbot-<env>/`, and on its host its unit, container, scripts and `/var/lib/currentbot-<env>` carry that name, as
does the instance's `Name` tag. No host runs two bots, and no role reads another environment's parameters.

The root runs the environments `bots` names (`variables.tf`): `prd` alone by default, which is the production
account; the development account applies with `-var 'bots={dev={}}'`. Every `release.sh` command takes `--env dev` or
`--env prd` and acts on that environment alone. Outputs are maps by environment.

## For a reviewer: two minutes

**What reaches it.** Nothing. The security group has no inbound rule, there is no load balancer, DNS name or
certificate, and there is no SSH key or port. The bot dials out to Slack (Socket Mode) and holds that connection open.
Shell access is SSM Session Manager, for whoever the account already lets use it.

**What it can reach.** Outbound TCP 443 only, to anywhere: Slack, Linear, the model router, and on the host side SSM,
S3 and Amazon Linux's package repositories. Where `private_link_to` is set, also UDP 51820 to that one address. DNS, the clock and instance metadata are link-local and need no rule. The
container cannot reach instance metadata (hop limit 1), so it cannot use the host's role.

**What the host's role may do.** Read its own SSM parameters (`/currentbot-<env>/*`: one SecureString per secret in `modules/bot/secrets.txt`
and one plain config), each named by its exact ARN, decrypt them through SSM only, and read its own images from its own
bucket. Beyond those it has only what the SSM agent needs, writes to its own log group, and metrics in the `Currentbot`
namespace.

**Where the secrets are, and who can decrypt them.** In SSM only, under its environment's own KMS key, whose policy refuses
Decrypt (and re-encryption and grants) to every principal but that environment's host role, administrators
included. OpenTofu
creates no parameter: the AWS provider decrypts a SecureString parameter on every refresh and saves the value in
state, whatever `ignore_changes` says, so this root names the parameters in the host's policy and `release.sh` writes
them. No secret is in OpenTofu state, a plan or user data; `deploy/aws/standup/secrets-out-of-state.py` refuses any
step 8 plan that would put one there, and CI runs it on this root. An administrator can still rewrite the key's
policy, which is the break-glass and leaves a `PutKeyPolicy` event in CloudTrail.

**What the container is.** Non-root (uid 10001), read-only root filesystem, every capability dropped,
`no-new-privileges`, a 1 GiB memory cap. Only `/data` (the volume) and a 64 MB `/tmp` are writable. The secrets reach
it as environment variables read from SSM at each start into a root-only file on tmpfs, which is deleted once the
container is created. A value with newlines (the GitHub App's PEM key) reaches it through the run script's own
environment and `docker create -e NAME` instead, never on a command line.

**What it stores, and for how long.** On its own encrypted EBS volume, mounted as `/data`:

- `hermes/state.db` and `hermes/sessions/`: the conversations, which hold Slack message text. Closed sessions and
  session files older than 7 days are pruned every 6 hours by the bot's own retention job (`bin/prune_sessions.py`
  in its repository, started beside the gateway by `bin/entrypoint.sh`).
- The guard's ledger, the record of what the bot filed in Linear.
- Log and `.jsonl` files outside `sessions/`, deleted at 30 days when the container starts.

The container's stdout (each turn's model, latency and outcome) goes to the log group `/currentbot/<env>`, kept 30 days
(Alerts). A failed turn's error detail is cut to its class and HTTP status before it is logged.

**Who can read it.** Anyone the account lets start an SSM session on the host, or read its volume's snapshots. Both
volumes use the account's default EBS key.

**One stack per account.** The alerts topic, the GuardDuty rule and the roles have fixed names, and `release.sh` finds
the host by its `Name` tag. Don't apply a second copy in the same account, in any region.

**Before the first apply.** `AWS_PROFILE=<admin-profile> deploy/aws/currentbot/reach-check.sh` lists every role and
user already in the account whose own policies would let it run a command or session on the bot's host, write its
parameters, pass or rewrite its roles, or rewrite a key policy. It reads IAM only. The account's administrators will be
on it. Anyone else on it could read the bot's secrets once it runs: scope them by tag first (for example, no
`ssm:SendCommand` or `ec2:*` without a `project` condition), or put the bot in an account of its own.

**Snapshots.** Data Lifecycle Manager snapshots the data volume daily at 03:00 UTC and keeps each one 7 days, matching the bot's own 7-day pruning of Slack
text. It runs as the environment's own role (`currentbot-<env>-snapshots`, `modules/bot/snapshots.tf`), which may snapshot
only volumes tagged `currentbot-<env>-snapshots=daily` (its data volume alone) and delete only the snapshots it tagged.

**Updates.** `dnf-automatic` applies Amazon Linux security updates daily, from the newest repository version. A new
kernel takes effect at the next reboot: a daily timer (04:00 UTC plus up to 30 minutes) reboots the host only when
`needs-restarting -r` says one is due, and the bot starts again once the data volume is mounted. These come from the host's first boot, so an existing host gets them when it is
replaced.

**How it heals.** The bot never starts unless the data volume is mounted (`RequiresMountsFor`, and `currentbot-<env>-run` checks
`mountpoint`;
it then stays stopped instead of looping). systemd restarts the container whenever it exits. Every 30 seconds a timer reads Docker's health
verdict and restarts a container Docker marks unhealthy (three failed checks 30 s apart). The health check is the
image's own: the Hermes gateway process is alive, its heartbeat is under two minutes old, Hermes's readiness checks
pass, Slack is connected, and a fresh connection to Slack succeeds. A failed underlying server is moved to new
hardware by EC2's automatic recovery, with the same volume.

## Releasing

`release.sh --env <env> secrets` creates or overwrites that environment's parameters, one named key at a time from
the secrets store, never a whole config. `DOPPLER_CONFIG` may name several configs, comma-separated; each key comes
from the first that holds it. The store must hold every secret in `modules/bot/secrets.txt`: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`,
`LINEAR_API_TOKEN`, `MISTRAL_CHAT_API_KEY`, `NOTION_API_TOKEN`, `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`,
`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` (a multi-line PEM; its newlines are kept),
`OSO_API_KEY` (the Gap Map tools' key), `TAFEREEL_KEY` and `TAFEREEL_DEPLOY_KEY` (the read-only task-tracker tool,
which the bot turns on only when both are set, with the settings `TAFEREEL_AGENT` and `TAFEREEL_ROOTS`), and `CURRENTBOT_ROUTE_APP_ID`, `CURRENTBOT_ROUTE_APP_INSTALLATION_ID` and
`CURRENTBOT_ROUTE_APP_PRIVATE_KEY` (the GitHub App that opens issues for the coding agent on the repositories in the
`CURRENTBOT_ROUTE_REPOS` setting; the bot routes tasks only when all three, that setting and the task-tracker pair are set),
and `AXIOM_QUERY_TOKEN` and `AXIOM_ORG_ID` (a read-only Axiom query token and the organization's id; the bot reads the
site's logs, as aggregates only, only when both are set). A key the store lacks stops `secrets` with "<KEY> is not in
<project>/<config>" before it writes the config parameter, except one listed in `modules/bot/optional-secrets.txt`:
`TAFEREEL_KEY` and `TAFEREEL_DEPLOY_KEY`, the three `CURRENTBOT_ROUTE_APP_*` keys, the Axiom pair, and `LINEAR_CLIENT_ID` and
`LINEAR_CLIENT_SECRET`, the Linear OAuth client pair. With the Linear pair set, the bot mints its
Linear token at every start and refuses to start if that fails; without it, the bot uses `LINEAR_API_TOKEN`. So
`secrets` skips an optional key the store lacks (an existing parameter is left as it is: delete it to stop using it),
`PLACEHOLDER=1` writes none of them, and the host's run script starts the bot without an optional parameter that does not
exist. Any other failure to read one still stops the start. Production holds the Linear pair today, so moving it to a new
account means writing both, as `secrets` does from a store that holds them. It holds no task-tracker key, so the bot
runs there without that tool until both keys are placed. Each value is held in a shell variable and never in a process's arguments.
It reaches the AWS CLI as `--cli-input-json` in a 0600 file in memory (`/dev/shm`), removed as soon as the call returns. A changed secret
reaches the container at its next start, so run `release.sh release` after `secrets`. Adding a secret means a line in
`modules/bot/secrets.txt`, then, in this order: the value in the store and a `secrets` run, a step 8 apply (the host's
policy), and `release.sh run-script`, which shows how the host's run script would change and installs it with
`INSTALL=1`. The run script refuses to start the bot while any listed parameter that is not optional is missing, so it goes in last.
`release.sh --env <env> env-names` then says, for each listed secret and setting, whether the running container has it,
by name only.

`enable-routing.sh --env <env> [tofu args]` runs those steps for task routing (the route App's three keys, the
tracker's two keys and `CURRENTBOT_ROUTE_REPOS`) and ends with `env-names`. `CHECK=1` writes nothing: it says which
keys the store holds, shows the plan, the run-script diff and what the container has. `FROM_READ_APP=1` copies the
route keys from the store's `GITHUB_APP_*` trio, for an App that already holds the issue permission. Before it writes
anything it refuses a run with no terminal and no `APPLY=1` (step 8 could not ask before applying) and runs `release.sh
compare`, refusing when the config parameter would lose a setting `CONFIG_DROP_OK` does not name. After the restart it
reads `status` every 15 s until the bot is healthy, for up to 300 s.

`APPLY=1 enable-routing.sh --env <env> off` turns it off: it takes `CURRENTBOT_ROUTE_REPOS` out of the store and the
config parameter, restarts the bot and checks that the running bot no longer has it. The keys and the host's policy stay,
so turning it on again is the same run as before. Issues already opened for the coding agent carry on in GitHub.

The bot's non-secret settings (channels, users, the model) are listed one per line in `modules/bot/config.txt`.
`secrets` writes the ones the store holds into the single `config` parameter as `KEY=VALUE` lines; each is optional.
Adding a setting means a line there and a `secrets` run, with no apply. `secrets` stops before writing anything when
the parameter holds a setting the store would drop, and names it: add it to the store, or list it in `CONFIG_DROP_OK`.

`ONLY="<KEY> <KEY>" release.sh --env <env> secrets` writes those parameters and leaves the rest alone (`config` names
the config parameter). Use it on a live environment: an engineer who cannot decrypt the secrets there cannot compare
them with the store either, so a full run rewrites every one.

`release.sh` needs no OpenTofu state: it finds the environment's host by its tags (`project=currentbot`,
`Name=currentbot-<env>`), and reads the bucket and the key from the host's `currentbot:images-bucket` and
`currentbot:secrets-key` tags. Its caller needs `ssm:PutParameter` on those parameters, `kms:Encrypt` and
`kms:GenerateDataKey` on the key, `s3:PutObject` on the bucket's `images/`, and on its `pinned/` `s3:ListBucket`,
`s3:GetObject`, `s3:PutObject`, `s3:GetObjectTagging` and `s3:PutObjectTagging`, `ec2:DescribeInstances`, and `ssm:SendCommand` with
`ssm:GetCommandInvocation` on the host. No operator step needs the host's role or Decrypt.
Only an image the bot's own CI signed is released. Its `publish` job, on a push to main, pushes the amd64 image to
`ghcr.io/currentai-org/currentbot` and signs it with cosign keyless.
`IMAGE=ghcr.io/currentai-org/currentbot@sha256:<digest> release.sh release` first runs `cosign verify` against exactly
that identity, the bot repository's `.github/workflows/ci.yml` on `refs/heads/main`, issued by GitHub Actions. An image
named by tag, a local image or an `ARCHIVE` already in the bucket is refused before anything is pulled or sent to the host.
Only after the signature checks does it pull the image, save it, upload it to the bucket, and have the host load it and
restart on it. The engineer needs `cosign` and `docker` logged in to `ghcr.io` with `read:packages`. The host never builds,
and nothing here has it pull from a registry. The adopted production host is the exception: the bot repository's own release
script (`replay/pin-prd.sh`) has it pull the verified digest from `ghcr.io`, which is what its `GHCR_PULL_TOKEN` is for. `release` prints the first health verdict; `release.sh status` prints the newest.

The bucket keeps each upload 3 days. A release that ends healthy (or, with placeholder tokens, connected to nothing
but Slack's refusal) also pins its image (`pins.sh`): a copy under `pinned/` tagged `currentbot:keep=current`, its
sha256 in the object's metadata, while the image before it becomes `keep=previous` and the one before that `keep=none`,
which the bucket expires a day later. Current and previous never expire, so going back to the previous release, however
old, is `IMAGE=<its digest> release.sh --env <env> release` (verified again) or, on the host
`currentbot-<env>-release <tag> <sha256 from the object's metadata>`; the host reads `pinned/` when `images/` has
expired. The host runs its own loaded copy of the image, so a restart, reboot or recovery
never reads the bucket. Every release uploads the image afresh, and the host loads the file only if its sha256 matches
the one `release.sh` computed for the archive it uploaded.

A host made before its scripts were named per environment has no `currentbot-<env>-release`, so `release` uploads the
image and then stops with exit 127. `release.sh --env <env> release-script` shows the script it would install, and
`INSTALL=1` installs it. That copies one file and restarts nothing. Then run `release` again. `run-script` is a separate
step, because a newer run script also turns on the log driver, which needs the log group and the host's log permissions.

A dev release can also run from GitHub Actions, with no AWS key and nobody's laptop: [`dev-release/`](dev-release/README.md)
is the role it uses.

## A stack from before environments

A stack applied before environments has its resources at the root's top level, and may hold its SSM parameters in
state; `step8-currentbot.sh` refuses it. One such stack ran both bots on one host: dev as `currentbot`, reading
`/currentbot/`, and prd as a hand-made `currentbot-prd`, reading `/currentbot-prd/` through a statement added to the
host's policy by hand. `split-shared-host.sh` moves it, stage by stage (`check`, `dev`, `revoke`, `adopt`, `prd`;
its header says what each does), without replacing the host or its volume:

- the five parameters leave state (they stay in SSM) and every resource moves to `module.bot["prd"]`, keeping its
  name through `adopted.tfvars` (`name = "currentbot"`);
- dev gets its own host, whose volume starts as a snapshot of the shared one, so it keeps its sessions and ledger;
- `revoke` takes dev's `/currentbot/` statement out of the old host's policy once dev has left it. Without it the
  adopt plan drops those grants, and the plan check refuses it (`plan-split-before-revoke.json`);
- the adopt apply then replaces the hand-made statement with the module's, which names every prd parameter;
  `adopted.tfvars` also names `GHCR_PULL_TOKEN` in prd's `host_parameters`: that host pulls the bot's image from the
  registry, and its root reads the token to log in;
- `prd` moves prd's files onto the volume and installs the module's scripts and units for it.

## Replacing the host

`step8-currentbot.sh apply '-replace=module.bot["<env>"].aws_instance.host'`, then `release.sh --env <env> release`
again. The parameters are not in
state, so a replacement leaves them as they are. The data volume is detached
from the old host and attached to the new one, which mounts it without formatting, so sessions and the ledger carry
over. The volume has `prevent_destroy`: a destroy of this root refuses it, and deleting it is a separate, deliberate
step.

## Taking it down

From the repository root, with the operator's profile:

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket>
deploy/aws/standup/step8-currentbot.sh destroy <guardrail-args>
deploy/aws/standup/step8-currentbot.sh delete-parameters --env prd
```

The destroy keeps the data volume and prints the command that deletes it. The parameters were never in state, so
`delete-parameters` is what removes the bot's secrets and config; it refuses while the environment is still in state
or its host is still in the account.

## Checking a new stack

After the first 03:00 UTC run following an apply, each environment's snapshot policy must have made a snapshot
tagged `currentbot-<env>-snapshots=data` (`currentbot-snapshots=data` for a stack adopted with `name = "currentbot"`):

```sh
aws --region "$REGION" ec2 describe-snapshots --owner-ids self --filters Name=tag:currentbot-prd-snapshots,Values=data \
  --query 'Snapshots[].[SnapshotId, StartTime, State]' --output text
```

No snapshot is a failure, not a delay. The likeliest cause is the role's `ec2:CreateAction` condition refusing DLM's
tags; DLM's `SnapshotsCreateFailed` metric (`AWS/EBS`, by `DLMPolicyId`) counts it.

In the rehearsal account, try adding `aws:SourceAccount` to the DLM trust (`modules/bot/snapshots.tf`); keep it if snapshots still
run.

## Alerts

Every alarm goes to one SNS topic per account, `currentbot-alerts` (`alerting.tf`):

| Alarm | Fires when | What AWS does |
| --- | --- | --- |
| `<name>-system-check` | the host's hardware fails its system status check for 2 minutes | recovers the instance onto new hardware |
| `<name>-instance-check` | the instance fails its own status check for 3 minutes | reboots it |
| `<name>-attached-ebs-check` | the host cannot reach a volume for 3 minutes | nothing: only a person can fix a volume |
| `<name>-snapshot-failed` | the daily DLM snapshot of the data volume fails | nothing |
| `<name>-heartbeat` | no healthy report from the bot for 5 minutes, including no report at all | nothing: the heal timer already restarts an unhealthy container |
| `<name>-withheld` | the guard cut a reply that copied another ticket's text | nothing |
| `<name>-brief-not-sent` | the weekday brief was due and could not be sent | nothing: after a failure the bot tries again until 16:00 Pacific, except when a restart cut the sending off. OK means half an hour without a new failure, not that the brief went out |
| GuardDuty rule | a finding of severity 4 or more in the account | nothing |

The heartbeat is the host's `currentbot-<env>-beat` timer: once a minute it sends `Currentbot/Healthy` (1 only for a
healthy container) to CloudWatch. A bot that was never released reads as down, so a new stack's heartbeat alarm stays
in ALARM until its first release. The container's output goes to the log group `/currentbot/<env>` (30 days) through
Docker's `awslogs` driver, non-blocking, so a CloudWatch outage never stalls the bot; `docker logs` on the host still
works. The console carries warnings and errors only, never message text, and the log group masks any email address
at ingest (`logs:Unmask` reads one back).

A host made before these alarms carries neither the heartbeat timer nor the log driver, because its first-boot script
is never rerun. After the apply, `release.sh --env <env> run-script` and then `INSTALL=1` gives it the log driver; the
heartbeat comes with a host replacement (Replacing the host). Until then its heartbeat alarm reads down.

The recover and reboot actions use CloudWatch's service-linked role `AWSServiceRoleForCloudWatchEvents`, which AWS
creates at the first apply that needs it (the applying role needs `iam:CreateServiceLinkedRole`). A destroy leaves
that role in the account, as AWS does for every service-linked role.

### Slack

Each environment in `slack_alert_envs` (`prd` by default) also posts its alarm changes to a Slack channel, through a
Slack Workflow Builder webhook trigger whose one variable is `text`. An EventBridge rule per environment matches its
seven alarms, and its target, an API destination, posts `{"text": "Currentbot prd: <alarm> is <state>: <reason>"}`.
No Slack app and no admin approval are needed: anyone who can build a workflow in the channel can make the trigger.

The destination holds the webhook's URL, so `slack-destination.sh` makes it outside OpenTofu and only its ARN reaches
state:

```sh
# The URL on stdin, never on a command line. On a re-run with a new URL the ARN stays the same.
<webhook URL> | AWS_PROFILE=<admin profile> deploy/aws/currentbot/slack-destination.sh
# Then apply with what it printed.
deploy/aws/standup/step8-currentbot.sh apply -var slack_destination_arn=arn:aws:events:...:api-destination/currentbot-slack/...
```

Run the script with `REGION` set to the root's `region` (both default to `eu-central-1`): a rule targets only a
destination in its own region. GuardDuty findings go to the topic and `alert_email` only, never to Slack.

`alert_email` adds an email subscriber to the topic instead or as well; the address must confirm before mail arrives.

GuardDuty findings name IP addresses, access keys' principals and resource ids. Use a private channel whose members
may see those, and for `alert_email` a mailbox the organization owns, never a person's own address. The GuardDuty rule
only fires where a detector is enabled in the stack's region; without one the rule exists and stays silent.

### Checking the alerts

After the apply, in the account (prd shown):

```sh
# The alarms reach the topic and the channel: force one into ALARM. It returns to its real state at the next
# evaluation, and each change posts. Use the
# attached-EBS alarm, which only notifies: forcing the instance or system check reboots or recovers the host.
aws --region "$REGION" cloudwatch set-alarm-state --alarm-name currentbot-prd-attached-ebs-check \
  --state-value ALARM --state-reason "alert path check"
# The GuardDuty rule fires in this account: sample findings arrive as events within a few minutes.
det=$(aws --region "$REGION" guardduty list-detectors --query 'DetectorIds[0]' --output text)
aws --region "$REGION" guardduty create-sample-findings --detector-id "$det" --finding-types 'Backdoor:EC2/C&CActivity.B'
# The heartbeat is arriving.
aws --region "$REGION" cloudwatch get-metric-statistics --namespace Currentbot --metric-name Healthy \
  --dimensions Name=Bot,Value=currentbot-prd --start-time "$(date -u -d '-10 min' +%FT%TZ)" \
  --end-time "$(date -u +%FT%TZ)" --period 60 --statistics Maximum --query 'Datapoints[].Maximum'
```

## A fixed outbound address

`fixed_address = true` in an environment's `bots` entry gives its host an Elastic IP, which a replaced host keeps. Set
it before naming the address in the Slack app's IP allow-list: Slack refuses the bot's token from any other address.
`tofu output fixed_address` prints it. Turning it on changes the running host's address, and the bot reconnects to Slack
by itself.

Where the address was attached by hand, import it before the next apply, with the same arguments the apply takes:

```sh
tofu import <apply-args> 'module.bot["prd"].aws_eip.host[0]' <eipalloc-id>
tofu import <apply-args> 'module.bot["prd"].aws_eip_association.host[0]' <eipassoc-id>
```

## A private link to one server

A server whose people ask the bot questions can reach it over WireGuard. The bot's host dials that server, so the host
still has no inbound rule. `private_link_to = "<the server's public IPv4 address>"` in an environment's `bots` entry lets
the host send UDP 51820 to that address and nowhere else; without it, HTTPS is the only way out. `tofu output outbound`
prints what each host may reach. Give the server a fixed address first, since the rule names it. This root makes the rule
alone: the tunnel is set up on the two machines, and a replaced host needs it set up again.

An apply leaves a rule that was added by hand in place, and neither shows it nor removes it. Import it before setting
`private_link_to`, or AWS refuses the second copy:

```sh
tofu import <apply-args> 'module.bot["prd"].aws_vpc_security_group_egress_rule.private_link[0]' <sgr-id>
```

`<apply-args>` must already hold `private_link_to`. Removing the setting later removes the rule.

## Restoring the data volume

A snapshot becomes a new volume that the environment adopts in place of the current one, which stays in the account
until you delete it. From the repository root, with the operator's profile (prd shown; for dev, its name throughout):

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> REGION=<region>
cd deploy/aws/currentbot
tofu init -input=false -reconfigure -backend-config=bucket="$STATE_BUCKET" -backend-config=region="$REGION"
old=$(tofu output -json data_volume_id | python3 -c 'import json, sys; print(json.load(sys.stdin)["prd"])')
az=$(aws --region "$REGION" ec2 describe-volumes --volume-ids "$old" --query 'Volumes[0].AvailabilityZone' --output text)
# The snapshots, oldest first; pick one.
aws --region "$REGION" ec2 describe-snapshots --owner-ids self --filters Name=tag:currentbot-prd-snapshots,Values=data \
  --query 'sort_by(Snapshots, &StartTime)[].[SnapshotId, StartTime]' --output text
new=$(aws --region "$REGION" ec2 create-volume --snapshot-id <snapshot-id> --availability-zone "$az" \
  --volume-type gp3 --encrypted --query VolumeId --output text)
aws --region "$REGION" ec2 wait volume-available --volume-ids "$new"
tofu state rm 'module.bot["prd"].aws_ebs_volume.data'
tofu import -var region="$REGION" <guardrail-args> 'module.bot["prd"].aws_ebs_volume.data' "$new"
../standup/step8-currentbot.sh apply <guardrail-args>
# The old volume is detached now; untag it so the snapshot policy stops taking it.
aws --region "$REGION" ec2 delete-tags --resources "$old" --tags Key=currentbot-prd-snapshots
host=$(tofu output -json instance_id | python3 -c 'import json, sys; print(json.load(sys.stdin)["prd"])')
aws --region "$REGION" ec2 start-instances --instance-ids "$host"
aws --region "$REGION" ec2 wait instance-running --instance-ids "$host"
# A running host takes a little longer to answer SSM, which release.sh goes through.
for _ in $(seq 1 60); do
  ping=$(aws --region "$REGION" ssm describe-instance-information --filters "Key=InstanceIds,Values=$host" \
    --query 'InstanceInformationList[0].PingStatus' --output text)
  [ "$ping" = Online ] && break
  sleep 5
done
[ "$ping" = Online ] || echo "$host is not Online in Systems Manager after 5 minutes" >&2
./release.sh --env prd status
```

The apply tags the new volume and moves the attachment: it stops the host, detaches the old volume and attaches the
new one. The host mounts it by its filesystem label at boot and starts the bot on its loaded image. Once `status`
says healthy and the data looks right, delete the old volume:
`aws --region "$REGION" ec2 delete-volume --volume-id "$old"`.
