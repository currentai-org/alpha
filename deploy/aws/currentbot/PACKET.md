# Currentbot in the production account: the one page

For the engineer who applies it. Currentbot is the team's Slack intake agent: one small host that dials out to Slack
and accepts no inbound connection. `README.md` beside this file is the full review: what reaches it, what its role may
do, where its secrets live and what it stores.

## What gets created

One stack, `deploy/aws/currentbot`, with its own names and the tag `project=currentbot`, and no account-wide change:

- a VPC with one public subnet and a security group with no inbound rule, and one EC2 host (t3.small) reached by SSM
  only, IMDSv2 required;
- an encrypted data volume for the bot's sessions and ledger, with a daily snapshot policy kept 7 days;
- a KMS key that only the host's role may decrypt with, and the role's policy naming its own parameters by ARN;
- a private image bucket whose uploaded images expire after 3 days;
- five CloudWatch alarms, a 30-day log group, a heartbeat, and an SNS topic with a GuardDuty rule.

The plan adds 35 resources. It creates no secret: the values go straight to SSM and never reach OpenTofu state.

## What it costs

About **$26 a month**: AWS list prices for eu-central-1, on-demand, read from the AWS Pricing API on 2026-12-05, for
730 hours. This is not a measured bill.

| Item | Month |
| --- | --- |
| t3.small host | $17.52 |
| Its public IPv4 address | $3.65 |
| gp3 storage: 20 GB root, 5 GB data | $2.38 |
| The KMS key | $1.00 |
| Five alarms and the heartbeat metric | $0.80 |
| Snapshots, at most the 5 GB volume | $0.27 |

Log ingestion is extra at $0.63 a GB. GuardDuty is billed to the account, not to this stack.

## The steps

All of them are in `docs/aws-org-standup.md`, Step 8, as blocks to paste. Nothing is edited by hand.

1. **Before the first apply:** `AWS_PROFILE=<admin-profile> deploy/aws/currentbot/reach-check.sh`. It lists every
   role in the account that could reach the bot's host, parameters or key, and changes nothing.
2. **Apply**, the `step8-apply` block: `deploy/aws/standup/step8-currentbot.sh apply <guardrail-args>`. A re-run
   prints `No changes.`
3. **Secrets and release**, the `step8-release` block. It writes these from the secrets store, one named key at a
   time: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `LINEAR_API_TOKEN`, `MISTRAL_CHAT_API_KEY`, `NOTION_API_TOKEN`,
   `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`,
   `OSO_API_KEY`, `TAFEREEL_KEY`, `TAFEREEL_DEPLOY_KEY`. Then it releases the signed image by digest.

## How to check it worked

- `release` ends with `health check: healthy`.
- Currentbot answers a message in the team's intake channel.
- `README.md`, "Checking the alerts": a forced alarm reaches the alerts channel. "Checking a new stack": the next
  morning, a snapshot exists.

## Taking it down

The `step8-destroy` block runs `step8-currentbot.sh destroy <guardrail-args>`. It removes everything except the data
volume, which it keeps, detached, with its snapshots. Deleting that volume is a separate step that names it, the
`step8-delete-volume` block.
