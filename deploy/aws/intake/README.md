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

**What the host's role may do.** Read its own five SSM parameters (`/currentbot/*`: four SecureString secrets and one
plain config), decrypt them through SSM only, and read its own images from its own bucket. Nothing else: no wildcard
resource, no other AWS API. The parameters are created holding `unset`; `release.sh` writes their values, so no
secret is in Terraform state or in user data.

**What the container is.** Non-root (uid 10001), read-only root filesystem, every capability dropped,
`no-new-privileges`, a 1 GiB memory cap. Only `/data` (the volume) and a 64 MB `/tmp` are writable. The secrets reach
it as environment variables read from SSM at each start into a root-only file on tmpfs, which is deleted once the
container is created.

**What it stores, and for how long.** On its own encrypted EBS volume, mounted as `/data`:

- `hermes/state.db` and `hermes/sessions/`: the conversations, which hold Slack message text. Closed sessions and
  session files older than 7 days are pruned every 6 hours by the bot's own retention job (`bin/prune_sessions.py`
  in its repository, started beside the gateway by `bin/entrypoint.sh`).
- The guard's ledger, the record of what the bot filed in Linear.
- Log and `.jsonl` files outside `sessions/`, deleted at 30 days when the container starts.

The container's stdout (each turn's model, latency and outcome) is Docker's local log on the host's encrypted root
volume, five files of 50 MB rotated, as on Alpha's hosts.

**Who can read it.** Anyone the account lets start an SSM session on the host, or snapshot its volume. Both volumes
use the account's default EBS key.

**How it heals.** systemd restarts the container whenever it exits. Every 30 seconds a timer reads Docker's health
verdict and restarts a container Docker marks unhealthy (three failed checks 30 s apart). The health check is the
image's own: the Hermes gateway process is alive, its heartbeat is under two minutes old, Hermes's readiness checks
pass, Slack is connected, and a fresh connection to Slack succeeds. A failed underlying server is moved to new
hardware by EC2's automatic recovery, with the same volume.

## Releasing

`release.sh secrets` writes the parameters, one named key at a time from the secrets store, never a whole config.
`IMAGE=<image> release.sh release` saves a local image of the bot (built from its own repository, amd64), uploads it to
the bucket, and has the host load it and restart on it. The host never builds and never pulls from a registry. It
prints the first health verdict; `release.sh status` prints the newest.

## Replacing the host

`step8-currentbot.sh apply -replace=aws_instance.host`, then `release.sh release` again. The data volume is detached
from the old host and attached to the new one, which mounts it without formatting, so sessions and the ledger carry
over. The volume has `prevent_destroy`: a destroy of this root refuses it, and deleting it is a separate, deliberate
step.
