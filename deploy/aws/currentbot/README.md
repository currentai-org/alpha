# Currentbot on AWS

Currentbot, the team's Slack intake agent, on one EC2 host: Hermes with a Slack connection and a Linear tool, in one
container. Step 8 of `docs/aws-org-standup.md` applies this root; `release.sh` is the engineer's side.

## For a reviewer: two minutes

**What reaches it.** Nothing. The security group has no inbound rule, there is no load balancer, DNS name or
certificate, and there is no SSH key or port. The bot dials out to Slack (Socket Mode) and holds that connection open.
Shell access is SSM Session Manager, for whoever the account already lets use it.

**What it can reach.** Outbound TCP 443 only, to anywhere: Slack, Linear, the model router, and on the host side SSM,
S3 and Amazon Linux's package repositories. DNS, the clock and instance metadata are link-local and need no rule. The
container cannot reach instance metadata (hop limit 1), so it cannot use the host's role.

**What the host's role may do.** Read its own twelve SSM parameters (`/currentbot/*`: eleven SecureString secrets and
one plain config), each named by its exact ARN, decrypt them through SSM only, and read its own images from its own
bucket. Nothing else: no wildcard resource, no other AWS API.

**Where the secrets are, and who can decrypt them.** In SSM only, under this stack's own KMS key, whose policy refuses
Decrypt (and re-encryption and grants) to every principal but the host's role, administrators included. OpenTofu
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

The container's stdout (each turn's model, latency and outcome) is Docker's local log on the host's encrypted root
volume, five files of 50 MB rotated, as on Alpha's hosts.

**Who can read it.** Anyone the account lets start an SSM session on the host, or read its volume's snapshots. Both
volumes use the account's default EBS key.

**Snapshots.** Data Lifecycle Manager snapshots the data volume daily at 03:00 UTC and keeps each one 7 days, matching the bot's own 7-day pruning of Slack
text. It runs as this stack's own role (`currentbot-snapshots`, `snapshots.tf`), which may snapshot only volumes tagged
`currentbot-snapshots=daily` (the data volume alone) and delete only the snapshots it tagged.

**Updates.** `dnf-automatic` applies Amazon Linux security updates daily, from the newest repository version. A new
kernel takes effect at the next reboot: a daily timer (04:00 UTC plus up to 30 minutes) reboots the host only when
`needs-restarting -r` says one is due, and the bot starts again once the data volume is mounted. These come from the host's first boot, so an existing host gets them when it is
replaced.

**How it heals.** The bot never starts unless the data volume is mounted (`RequiresMountsFor`, and `currentbot-run` checks `mountpoint`;
it then stays stopped instead of looping). systemd restarts the container whenever it exits. Every 30 seconds a timer reads Docker's health
verdict and restarts a container Docker marks unhealthy (three failed checks 30 s apart). The health check is the
image's own: the Hermes gateway process is alive, its heartbeat is under two minutes old, Hermes's readiness checks
pass, Slack is connected, and a fresh connection to Slack succeeds. A failed underlying server is moved to new
hardware by EC2's automatic recovery, with the same volume.

## Releasing

`release.sh secrets` creates or overwrites the parameters, one named key at a time from the secrets store, never a
whole config. The store must hold all eleven secrets in `secrets.txt`: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`,
`LINEAR_API_TOKEN`, `MISTRAL_CHAT_API_KEY`, `NOTION_API_TOKEN`, `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`,
`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` (a multi-line PEM; its newlines are kept) and
`OSO_API_KEY` (the Gap Map tools' key). Each value is held in a shell variable and reaches the AWS CLI as
`--cli-input-json` on its standard input: never in a file and never in a process's arguments. A changed secret
reaches the container at its next start, so run `release.sh release` after `secrets`. Adding a secret means a line in
`secrets.txt`, a step 8 apply (the host's policy), and `release.sh run-script`.

`release.sh` needs no OpenTofu state: it finds the host by its tags (`project=currentbot`, `Name=currentbot`), the
bucket by its `currentbot-images-` name, and uses the key `alias/currentbot-secrets`. Its caller needs
`ssm:PutParameter` on the twelve parameters, `kms:Encrypt` and `kms:GenerateDataKey` on the key, `s3:ListAllMyBuckets`,
`s3:PutObject` on the bucket's `images/`, `ec2:DescribeInstances`, and `ssm:SendCommand` with
`ssm:GetCommandInvocation` on the host. No operator step needs the host's role or Decrypt.
`IMAGE=<image> release.sh release` saves a local image of the bot (built from its own repository, amd64), uploads it to
the bucket, and has the host load it and restart on it. The host never builds and never pulls from a registry. It
prints the first health verdict; `release.sh status` prints the newest.

The bucket keeps each upload 3 days. The host runs its own loaded copy of the image, so a restart, reboot or recovery
never reads the bucket. Every release uploads the image afresh, and the host loads the file only if its sha256 matches
the one `release.sh` computed for the archive it uploaded.

## Moving a stack whose state holds its parameters

A stack applied from an older checkout has its parameters in state, as `aws_ssm_parameter.secret` and
`aws_ssm_parameter.config`, and the state holds every secret's value (the provider wrote it there at each refresh).
`step8-currentbot.sh` refuses such a stack until they are out of state. A host set up before the GitHub App and OSO
secrets also reads `OSO_API_KEY` from `/currentbot-prd/`, through a grant made by hand, and its run script does not
read the four newer secrets. The move does not replace the host; each step reads no secret back:

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> REGION=<region>
cd deploy/aws/currentbot
tofu init -input=false -reconfigure -backend-config=bucket="$STATE_BUCKET" -backend-config=region="$REGION"
# 1. All twelve parameters under /currentbot/, from the store: creates OSO_API_KEY and any of the GitHub App's three
#    that are missing, and overwrites the rest. Encrypt only; the running bot is not touched.
DOPPLER_PROJECT=<bot-project> DOPPLER_CONFIG=<bot-config> ./release.sh secrets
# 2. Out of state, values and all. state rm reads nothing from AWS, and the live parameters stay.
tofu state list | grep '^aws_ssm_parameter\.\(secret\|config\)' | while read -r a; do tofu state rm "$a"; done
# 3. The host's policy names the twelve by ARN, and the key's deny drops the administrators' exemption. In place.
../standup/step8-currentbot.sh apply <guardrail-args>
# 4. This checkout's run script on the host (all eleven secrets, the PEM by name), and a restart on its own image.
./release.sh run-script
./release.sh status
```

Run 3 and 4 together: the apply removes the hand-made grant if it was written into the host's policy, and until 4 the
old run script may still read `/currentbot-prd/`. The plan in 3 should change only `aws_iam_role_policy.host` and
`aws_kms_key.secrets`, in place: no instance, volume or attachment, and no parameter. `status` should say healthy.

Then check that state holds no value, from the same directory. It prints one line per parameter in state, the name and
whether a value is there, never the value:

```sh
tofu state pull | jq -c '.resources[] | select(.type == "aws_ssm_parameter") | .mode as $m | .instances[]
  | {mode: $m, name: .attributes.name, value_in_state: ((.attributes.value // "") != "")}'
```

The only line should be the `data` source for Amazon Linux's AMI id (`/aws/service/ami-amazon-linux-latest/...`), a
public value, with `true`. A `managed` line means step 2 missed a parameter.

## Replacing the host

`step8-currentbot.sh apply -replace=aws_instance.host`, then `release.sh release` again. The parameters are not in
state, so a replacement leaves them as they are. The data volume is detached
from the old host and attached to the new one, which mounts it without formatting, so sessions and the ledger carry
over. The volume has `prevent_destroy`: a destroy of this root refuses it, and deleting it is a separate, deliberate
step.

## Checking a new stack

After the first 03:00 UTC run following an apply, the snapshot policy must have made a snapshot tagged
`currentbot-snapshots=data`:

```sh
aws --region "$REGION" ec2 describe-snapshots --owner-ids self --filters Name=tag:currentbot-snapshots,Values=data \
  --query 'Snapshots[].[SnapshotId, StartTime, State]' --output text
```

No snapshot is a failure, not a delay. The likeliest cause is the role's `ec2:CreateAction` condition refusing DLM's
tags; DLM's `SnapshotsCreateFailed` metric (`AWS/EBS`, by `DLMPolicyId`) counts it.

In the rehearsal account, try adding `aws:SourceAccount` to the DLM trust (`snapshots.tf`); keep it if snapshots still
run.

## Restoring the data volume

A snapshot becomes a new volume that the stack adopts in place of the current one, which stays in the account until
you delete it. From the repository root, with the operator's profile:

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> REGION=<region>
cd deploy/aws/currentbot
tofu init -input=false -reconfigure -backend-config=bucket="$STATE_BUCKET" -backend-config=region="$REGION"
old=$(tofu output -raw data_volume_id)
az=$(aws --region "$REGION" ec2 describe-volumes --volume-ids "$old" --query 'Volumes[0].AvailabilityZone' --output text)
# The snapshots, oldest first; pick one.
aws --region "$REGION" ec2 describe-snapshots --owner-ids self --filters Name=tag:currentbot-snapshots,Values=data \
  --query 'sort_by(Snapshots, &StartTime)[].[SnapshotId, StartTime]' --output text
new=$(aws --region "$REGION" ec2 create-volume --snapshot-id <snapshot-id> --availability-zone "$az" \
  --volume-type gp3 --encrypted --query VolumeId --output text)
aws --region "$REGION" ec2 wait volume-available --volume-ids "$new"
tofu state rm aws_ebs_volume.data
tofu import -var region="$REGION" <guardrail-args> aws_ebs_volume.data "$new"
../standup/step8-currentbot.sh apply <guardrail-args>
# The old volume is detached now; untag it so the snapshot policy stops taking it.
aws --region "$REGION" ec2 delete-tags --resources "$old" --tags Key=currentbot-snapshots
aws --region "$REGION" ec2 start-instances --instance-ids "$(tofu output -raw instance_id)"
./release.sh status
```

The apply tags the new volume and moves the attachment: it stops the host, detaches the old volume and attaches the
new one. The host mounts it by its filesystem label at boot and starts the bot on its loaded image. Once `status`
says healthy and the data looks right, delete the old volume:
`aws --region "$REGION" ec2 delete-volume --volume-id "$old"`.
