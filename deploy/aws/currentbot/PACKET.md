# Currentbot in the organization's AWS account

For the administrator who owns the account. Currentbot is the team's Slack intake agent: one small host that dials out
to Slack and accepts no inbound connection. This page is the whole job, in order. `README.md` beside it is the security
review: what the host can reach, where its secrets live, what it stores and who can read it.

You need nothing from the other steps of `docs/aws-org-standup.md`: no E2B host, agent service, custodial key or web
app.

## Who does what

| Who | Does |
| --- | --- |
| Administrator | steps 1, 2, 4, 5 and 7: the account's baseline, every apply, the engineer's permission set |
| Engineer | steps 3 and 6: stopping the old bot, sharing its data, the bot's secrets, the release |

The bot is down from step 3 until step 6 ends. Do steps 1 and 2 on an earlier day.

**The message this packet came with fills in** what a public page can't: the engineer's name and sign-in address, how to
send them things, the bot's secrets project and config, and the image digest to release. Nobody sends a secret value
in that message or in reply; the one secret you handle is the webhook URL in step 7.

## What gets created

One stack, `deploy/aws/currentbot`, tagged `project=currentbot`:

- a VPC with one public subnet and a security group with no inbound rule, and one EC2 host (t3.small) reached by SSM
  only, IMDSv2 required, with one Elastic IP;
- an encrypted 5 GB data volume for the bot's sessions and ledger, with a daily snapshot kept 7 days;
- a KMS key that only the host's role may decrypt with;
- a private image bucket;
- six CloudWatch alarms, a 30-day log group, a heartbeat, and an SNS topic with a GuardDuty rule.

The stack is 39 resources, or 40 with an alert mailbox. Sending alarms to Slack (step 7) adds 4 more. No secret is in
the plan or the state: the engineer writes the values straight to SSM.

It costs about **$26 a month** at eu-central-1 list prices, on-demand, for 730 hours: the host $17.52, its address
$3.65, storage $2.38, alarms and metrics $1.20, the key $1.00, snapshots at most $0.27. Logs are $0.63 a GB. Step 1's
state key is $1 more, and GuardDuty and CloudTrail are billed to the account.

## Every role, provider and grant

**You create these.** No OIDC provider is needed: no CI job deploys this stack.

| What | Grants | Needed by | How |
| --- | --- | --- | --- |
| The role you apply with | for the stack: create and tag in EC2 (VPC, instance, volume, address, snapshot copy), IAM (roles, inline policies, one instance profile, `iam:PassRole`, `iam:CreateServiceLinkedRole`), KMS, S3, SNS, EventBridge, CloudWatch, CloudWatch Logs and Data Lifecycle Manager, and `ssm:GetParameter` on Amazon's public image parameter. For steps 4 and 6: `ssm:StartSession` and `ssm:DescribeInstanceInformation`. For step 7: EventBridge connections, which keep the webhook in Secrets Manager. For steps 1 and 2: CloudTrail, GuardDuty, Access Analyzer, Cost Explorer, `organizations:DescribeOrganization`, `iam:List*`, `iam:SimulatePrincipalPolicy` and `servicequotas:GetServiceQuota`. For step 5: creating and assigning a permission set | steps 1, 2, 4, 5 and 7, and 6 if a release fails | your own admin role. Every rehearsal used full administrator rights, so a narrower role is untested |
| State bucket policy | denies everyone but your admin roles the `currentbot/` state (and an `e2b/` one, unused here); denies plain HTTP | the stack's state | `step0-state.sh`, step 1 |
| Trail bucket policy | lets CloudTrail write its logs; denies plain HTTP | the trail, if your organization has none | `step0-baseline.sh`, step 1 |
| The engineer's permission set | on this bot: write and read its parameters (the secrets stay unreadable, below), list, upload, read and tag its images, run commands and sessions on its host. Across the account: read command results, describe EC2 (every instance's user data included) and Auto Scaling, and use KMS keys through S3 and SSM only. It denies changing tags, which scope the rest | step 6 | `engineer-policy.sh`, step 5 |
| Use of the engineer's transfer key, from your side | `kms:DescribeKey`, `Decrypt`, `ReEncrypt*`, `GenerateDataKey*` and `CreateGrant` on the key ARN step 3 prints | step 4's snapshot copy | an administrator already holds it; add it to a narrower role |

A session on the host is root there, so the engineer can read the bot's secrets while it runs. Grant that set
knowingly.

**The stack creates these**, when you apply it. The roles take `permissions_boundary_arn` and `iam_path`; the host's
instance profile takes no path.

| Role | Trusted by | Grants |
| --- | --- | --- |
| `currentbot-prd-host` (and its instance profile) | `ec2.amazonaws.com` | the SSM agent; `ssm:GetParameter` on its own 14 parameters by ARN; `kms:Decrypt` on its own key through SSM; `s3:GetObject` on its own images; write its own log streams; `cloudwatch:PutMetricData` in the `Currentbot` namespace |
| `currentbot-prd-snapshots` | `dlm.amazonaws.com` | snapshot the volume tagged for it; tag a snapshot as it is made; delete only the snapshots it tagged; describe volumes, instances and snapshots |
| `currentbot-alerts-slack` (step 7) | `events.amazonaws.com`, this account only | `events:InvokeApiDestination` on the one Slack destination |

| Resource policy | Says |
| --- | --- |
| the key's policy | the account administers it; `Decrypt`, `ReEncrypt` and `CreateGrant` are denied to everyone but the host's role |
| the SNS topic's policy | only this account's `currentbot-*` alarms and its GuardDuty rule may publish |

**AWS creates these itself**, the first time something needs them. A service control policy must allow them:

| Service-linked role | When |
| --- | --- |
| `AWSServiceRoleForCloudWatchEvents` | the apply, for the alarms that recover or reboot the host |
| `AWSServiceRoleForAmazonGuardDuty`, and `AWSServiceRoleForAmazonGuardDutyMalwareProtection` with that plan on | step 1, if GuardDuty is not on yet |
| `AWSServiceRoleForAccessAnalyzer` | step 1, if the account has no analyzer |
| `AWSServiceRoleForAutoScaling` | step 1; this stack doesn't use it |
| `AWSServiceRoleForAmazonEventBridgeApiDestinations` | step 7 |

## The steps

You need Linux, OpenTofu 1.13.x, AWS CLI v2 with the Session Manager plugin, `python3`, `git` and a clone of this
repository at `main`'s tip. Run everything from the clone's root, in bash. Each block sets what it needs, so it can
run in a new terminal. This page is for `eu-central-1` only, the region the bot's data is in.

**1. Administrator: the account.** Use a member account, not the management account. `<admin-role-patterns>` are your
admin roles' ARNs; `docs/aws-org-standup.md`, Step 0, shows the form for an Identity Center role.

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<a-new-bucket-name> REGION=eu-central-1
ADMIN_ROLE_PATTERNS='<admin-role-patterns>' deploy/aws/standup/step0-state.sh
deploy/aws/standup/step0-baseline.sh
# The vCPU limit for ordinary instances. The host needs 2; a new account can have fewer.
aws --region $REGION service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A \
  --query Quota.Value --output text
```

Each item prints `created`, `ok` or `skip`. The baseline turns on GuardDuty, a trail and an access analyzer, and skips
a trail or GuardDuty your organization already supplies. Its last item, a cost monitor, can fail in a new member
account; everything before it is in place, and Currentbot doesn't need it.

**Send the engineer** the account's 12-digit id.

**2. Administrator: who could already reach the bot.** This reads IAM and changes nothing.

```sh
export AWS_PROFILE=<admin-profile> REGION=eu-central-1
deploy/aws/currentbot/reach-check.sh
```

Your administrators will be listed. Anyone else listed could read the bot's secrets once it runs, so narrow their
access first. The check asks about the ways in that we know of: commands and sessions on the host, its parameters, roles
and keys, changing its user data, and using a snapshot of its disk. It isn't proof that nobody else can get in, and it
doesn't simulate service control or resource policies.

**3. Engineer: stop the old bot and share its data.** A snapshot under AWS's default EBS key can't be shared with
another account, so the data crosses under a key made for the move. In the old account, look before you stop anything:

```sh
export AWS_PROFILE=<old-account-profile> AWS_REGION=eu-central-1
ORG=<org-account-id> HOST=<old-instance-id> VOLUME=<old-data-volume-id>
aws ec2 describe-volumes --volume-ids "$VOLUME" --output text \
  --query 'Volumes[0].[Size, Attachments[0].InstanceId, Tags[?Key==`Name`]|[0].Value]'
aws ec2 describe-instances --instance-ids "$HOST" --output text \
  --query 'Reservations[0].Instances[0].Tags[?Key==`Name`]|[0].Value'
```

Go on only if the size is 5 (GB), the host is the one you named, and its name is `currentbot-prd`. The volume must be
the one mounted there at `/var/lib/currentbot-prd/data`. Here its id is the serial, without the dash after `vol`:

```sh
aws ssm start-session --target "$HOST" --document-name AWS-StartInteractiveCommand \
  --parameters command="lsblk -o SERIAL,MOUNTPOINT"
```

Compare the bot's live settings with the secrets store, since the new account's bot will run on the store's alone:

```sh
REGION=eu-central-1 DOPPLER_PROJECT=<bot-project> DOPPLER_CONFIG=<bot-config> \
  deploy/aws/currentbot/release.sh --env prd compare
```

Every `/currentbot-prd/config` line must say `same`. A setting it `would drop` has to go into the store first, unless
the bot's code no longer reads it: the bot starts without it and says nothing. Secrets read `unreadable here`, because
only the host may decrypt them; each must end `in <bot-project>/<bot-config>`, unless
`modules/bot/optional-secrets.txt` names it.

Look at what is on the data disk, because all of it moves. A `dev-before-split` folder is an old development bot's
data: delete it, or tell the administrator it is coming.

```sh
aws ssm start-session --target "$HOST" --document-name AWS-StartInteractiveCommand \
  --parameters command="sudo ls /var/lib/currentbot-prd/data"
```

Last, check that your machine can release the image, while the old bot still runs. It needs `doppler`, `cosign`, and
`docker` logged in to `ghcr.io` with `read:packages`:

```sh
image=<currentbot-image-digest>
cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity \
  https://github.com/currentai-org/currentbot/.github/workflows/ci.yml@refs/heads/main "$image" >/dev/null &&
  docker pull --platform linux/amd64 "$image"
```

Then, in the same terminal, run the move. The parentheses make
it stop at its first failure.

```sh
(
set -euo pipefail
OLD=$(aws sts get-caller-identity --query Account --output text)
key=$(aws kms create-key --description "Currentbot move, delete after" \
  --query KeyMetadata.Arn --output text --policy "$(cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Principal":{"AWS":"arn:aws:iam::$OLD:root"},"Action":"kms:*","Resource":"*"},
 {"Effect":"Allow","Principal":{"AWS":"arn:aws:iam::$ORG:root"},"Resource":"*",
  "Action":["kms:DescribeKey","kms:Decrypt","kms:ReEncrypt*","kms:GenerateDataKey*"]},
 {"Effect":"Allow","Principal":{"AWS":"arn:aws:iam::$ORG:root"},"Resource":"*","Action":"kms:CreateGrant",
  "Condition":{"Bool":{"kms:GrantIsForAWSResource":"true"}}}]}
JSON
)")
echo "key $key"
# The bot stops here. Stopping the host keeps its volume and address for a rollback.
aws ec2 stop-instances --instance-ids "$HOST" >/dev/null
aws ec2 wait instance-stopped --instance-ids "$HOST"
snap=$(aws ec2 create-snapshot --volume-id "$VOLUME" --query SnapshotId --output text)
echo "snapshot $snap"
aws ec2 wait snapshot-completed --snapshot-ids "$snap"
share=$(aws ec2 copy-snapshot --source-region "$AWS_REGION" --source-snapshot-id "$snap" \
  --encrypted --kms-key-id "$key" --query SnapshotId --output text)
echo "shared copy $share"
aws ec2 wait snapshot-completed --snapshot-ids "$share"
aws ec2 modify-snapshot-attribute --snapshot-id "$share" --attribute createVolumePermission \
  --operation-type add --user-ids "$ORG"
echo "SEND: snapshot $share, key $key"
)
```

**Send the administrator** the `SEND:` line. If it doesn't appear, a command failed or a wait gave up, which happens
after about ten minutes. Set `key`, `snap` and `share` to the ids already printed, then run the command that stopped
again, and go on only once it succeeds. Never take the snapshot before the host reads `stopped`: the bot would still be
writing.

**4. Administrator: copy the data in, then apply.** The copy is under your account's own key, so it no longer depends on
the old account.

```sh
export AWS_PROFILE=<admin-profile> AWS_REGION=eu-central-1
mine=$(aws ec2 copy-snapshot --source-region "$AWS_REGION" --source-snapshot-id <shared-snapshot-id> \
  --encrypted --description "Currentbot data, from the old account" --query SnapshotId --output text)
echo "started: $mine"
aws ec2 wait snapshot-completed --snapshot-ids "$mine" && echo "copied: $mine"
```

Go on only once it prints `copied:` with a snapshot id. A `started:` line alone proves nothing: AWS prints an id even
for a snapshot it can't read. If the wait ends with `Max attempts exceeded`, run the last line again in the same
terminal. If it ends with `terminal failure state`, that copy has failed for good: check the snapshot id, ask the
engineer whether the share went through, then run the whole block again. The stack reads that id once, when it makes the
volume: an empty one gives the bot an empty disk, another snapshot gives it the wrong data, and correcting it later
changes nothing.

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> REGION=eu-central-1
deploy/aws/standup/step8-currentbot.sh apply \
  -var 'bots={prd={data_snapshot="<copied-snapshot-id>"}}' \
  -var alert_email=<a-mailbox-your-organization-owns> <guardrail-args>
```

It shows the plan, `38 to add`, and waits for you to type `yes`. The mailbox gets the alarms and GuardDuty findings once
someone clicks the link AWS mails to it. Findings go nowhere else, so leave that line out (`37 to add`) only if your
organization already watches GuardDuty. `<guardrail-args>` is `-var permissions_boundary_arn=<arn>` and
`-var iam_path=<path>` if your organization requires them, or nothing. An apply refused on `iam:CreateRole` needs one of
them: add it and run the same command again, and it carries on from where it stopped.

Then wait for the host to finish setting itself up, and give it its fixed address. The address comes second because
attaching it cuts the host's connections. `<instance-id>` is the `instance:` line the apply printed:

```sh
export AWS_PROFILE=<admin-profile>
aws --region eu-central-1 ssm start-session --target <instance-id> \
  --document-name AWS-StartInteractiveCommand --parameters command="sudo cloud-init status --wait"
```

It must end with `status: done`. If the session won't open yet, or closes early, run it again after a minute: a new
host takes a while to register, and its setup restarts the agent the session runs on. On `status: error`, run the
apply again with `'-replace=module.bot["prd"].aws_instance.host'` added, which keeps the data volume, and wait again.
Then run the same apply with the address turned on,
`'bots={prd={fixed_address=true,data_snapshot="<copied-snapshot-id>"}}'`: `2 to add`. Pass those arguments on every
later apply; a re-run prints `No changes.` The heartbeat alarm stays on until step 6.

Check that the volume came from the copy, and print what the engineer needs:

```sh
export AWS_PROFILE=<admin-profile>
aws --region eu-central-1 ec2 describe-volumes --filters Name=tag:Name,Values=currentbot-prd-data \
  --query 'Volumes[].[VolumeId, SnapshotId, State]' --output text
(cd deploy/aws/currentbot && tofu output)
```

The second column must be your copied snapshot. **Send the engineer** the `tofu output` lines, which hold names and ids
only.

**5. Administrator: the engineer's access.** This prints a policy; `<images_bucket>` is in step 4's output. In
Identity Center, paste it as the inline policy of a new permission set and assign that to the engineer, in this
account only. Without Identity Center, attach it to a role the engineer can assume. **Send the engineer** the sign-in
page and the set's or role's name.

```sh
ACCOUNT=<org-account-id> CURRENTBOT_ENVS=prd CURRENTBOT_IMAGES_BUCKETS=<images_bucket> \
  env -u STATE_BUCKET deploy/aws/standup/engineer-policy.sh
```

**6. Engineer: secrets and release.** First add the new `fixed_address` to the Slack app's IP allow-list if the app has
one, and keep the old address there for a rollback.

```sh
export AWS_PROFILE=<engineer-profile>
DOPPLER_PROJECT=<bot-project> DOPPLER_CONFIG=<bot-config> deploy/aws/currentbot/release.sh --env prd secrets
IMAGE=<currentbot-image-digest> deploy/aws/currentbot/release.sh --env prd release
```

`<currentbot-image-digest>` is the whole `ghcr.io/currentai-org/currentbot@sha256:<digest>`. `secrets` copies the keys
named in `modules/bot/secrets.txt`, one at a time, and stops if a required one is missing. `release` refuses an image
the bot's own CI didn't sign, and prints `health check: healthy`.

Run `release` only once `secrets` has finished. A release takes about 6 minutes. If it stops because it could not send
a command, the administrator checks that the host is `Online`, and the engineer runs it again:

```sh
export AWS_PROFILE=<admin-profile>
aws --region eu-central-1 ssm describe-instance-information --query 'InstanceInformationList[].[InstanceId,PingStatus]' --output text
```

If the health check ends any other way, such as `Slack is not connected`, the new bot isn't working. For
Slack, correct its tokens in the secrets store, then run `secrets` and `release` again. For any other reason, or if that
doesn't help, roll back as described below.

**7. Administrator: alarms to Slack (optional).** The engineer makes a webhook trigger in the alerts channel
(`README.md`, Slack) and passes you its URL through a one-time secret link or a shared password vault. Paste it at the
prompt, which doesn't show it:

```sh
export AWS_PROFILE=<admin-profile> STATE_BUCKET=<state-bucket> REGION=eu-central-1
IFS= read -rsp 'Webhook URL: ' url; printf '%s' "$url" | deploy/aws/currentbot/slack-destination.sh; unset url
```

Then run step 4's apply again with every argument it had, plus `-var slack_destination_arn=<printed-arn>`. The plan is
`4 to add`.

## How to check it worked

- Currentbot answers a message in its test channel, and remembers a thread from before the move.
- It can read one thing from each service it is connected to. `healthy` covers Slack but not the other services' keys.
- `README.md`, "Checking the alerts": a forced alarm reaches the alerts channel.
- The next morning, a snapshot exists (`README.md`, "Checking a new stack").

## Rolling back

Both hosts hold the same Slack app's tokens, and Slack splits messages between two live connections, so never run
both. The administrator stops the new host: `AWS_PROFILE=<admin-profile> aws --region eu-central-1 ec2 stop-instances
--instance-ids <new-instance-id>`. Once it is stopped, the engineer starts the old one in the old account with
`start-instances`, and it comes back with its own volume and address. What the bot learned in between stays on the new
host.

After a day without trouble, the engineer deletes the two snapshots in the old account, schedules the move key's
deletion and tears down the old stack. You delete your copied snapshot; the volume no longer needs it.

## Taking it down

`docs/aws-org-standup.md`, Step 8, has the commands. The destroy keeps the data volume. The bot's
parameters under `/currentbot-prd/` were never in state: after the destroy, delete them with
`deploy/aws/standup/step8-currentbot.sh delete-parameters --env prd`. These also stay until you delete them: the volume's snapshots, the `currentbot-slack` connection
and destination, the engineer's permission set, the service-linked roles, and everything step 1 made.

The destroy refuses while the stack holds the Elastic IP, because releasing an address can't be undone. To go ahead,
first run `tofu state rm 'module.bot["prd"].aws_eip.host[0]'` in `deploy/aws/currentbot`, with your admin profile set,
and release the address yourself afterward.

## What has been rehearsed

In one account: the apply, a restore from a snapshot, a signed release, a forced alarm and the destroy.

Between two accounts, on a 5 GB disk of made-up files: steps 3 and 4 in order, with a stand-in host that wrote to the
disk every second until it was stopped. Stopping it, the snapshot and the two copies took about two minutes. The new
host came up with every file, the last second's writes included, and the move key is not needed after the copy. The
first apply, the host's own setup and the second apply took about three and a half minutes, and a further apply found
nothing to change.

Under a service control policy that refuses a role with no path and no boundary: the first apply without
`<guardrail-args>` stopped partway, and the same command with `iam_path` set finished it.

Never tried:

- step 4's alarm mailbox together with the snapshot;
- moving the real bot: the stand-in ran no release and held no Slack connection;
- a permissions boundary, or any other service control policy;
- an applying role narrower than administrator.
