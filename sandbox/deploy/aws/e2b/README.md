# E2B Embed, the agent sandbox host

One VM running the whole E2B runtime ([e2b-dev/infra `embed/`](https://github.com/e2b-dev/infra/tree/main/embed),
Apache-2.0, pinned by commit in `main.tf`), plus a DNS firewall, egress logs and a snapshot clean-up timer.
`api/sandbox_e2b.py` drives it as the agent's sandbox backend (`AGENT_SANDBOX_BACKEND=e2b`).
Stand it up with [`docs/aws-org-standup.md`](../../../../docs/aws-org-standup.md), step 2.

## No port faces the internet

Embed answers plain HTTP, and the team key, people's code and their files all travel over it.

- **The agent reaches the host over a VPC peering.** The agent root (`../agent/network.tf`) peers its VPC with this
  one and adds the only rules that admit anything to 3000 (API) and 3002 (sandboxes): from the agent instance's
  security group, nothing else.
- **The module's one client CIDR is `192.0.2.1/32`**, a documentation address (RFC 5737) no packet comes from. The
  module requires one.
- **The sandbox firewall** (`host-config.sh`, applied by the `<stack name>-host-config` SSM association) blocks
  sandboxes from the instance metadata service (`POTLUCK_IMDS`) and from private, loopback and link-local ranges
  (`POTLUCK_GUEST`). The same script gives the host a persistent journal capped at 1 GB and sets `OOMScoreAdjust=-900`
  on journald and the SSM agent, so a host short of memory stays reachable. A host whose association has not reached
  **Success** has no firewall and must not serve.
- **Shell access is Session Manager** (`tofu output session_command`). No SSH port is open.

## The team key

Embed mints the team key on first boot. The apply writes it to the SSM SecureString `/<stack name>/team-api-key`, and
`../agent/deploy.sh` reads it from there into the agent's env, so the key never passes through a shell or a secrets
store. `tofu output team_key_parameter` names the parameter; this root never prints the key.

The state holds the key and Embed's admin token. It is encrypted by OpenTofu with the KMS key `state_kms_key`
(default `alias/tofu-state`, made by `deploy/aws/standup/step0-state.sh`) on top of the bucket's own encryption, and
the bucket policy lets only the admin roles read `e2b/*`. Saved plans are encrypted the same way.

## Apply

OpenTofu 1.13 only; the lock file's providers are OpenTofu's. `deploy/aws/standup/step2-e2b-host.sh` runs the apply,
waits for the host-config association, and prints the instance id and the team key's parameter. By hand:

    tofu init -backend-config=bucket=<state-bucket> -backend-config=region=<region>
    tofu plan -out=<private dir>/e2b.tfplan
    tofu apply <private dir>/e2b.tfplan

Inputs: `stack` (default `develop`), `region` (`eu-central-1`; the agent pair must be in the same region),
`instance_type` (`m8i.xlarge`), `hugepages` (5120, ten running 1024 MiB sandboxes), `root_volume_size_gb` (600),
`sandbox_image` (the signed image the host builds its template from), `ami` (empty boots Ubuntu),
`team_key_from_stack` (empty mints a key), `extra_tags` (added to every resource; the
`project`, `backend` and `stack` tags are fixed because IAM conditions match them), `state_kms_key`.

`step2-e2b-host.sh` passes `sandbox_image` as this checkout's image pinned to its digest
(`../../e2b-template/wait-for-image.sh`), and the host-config association builds the `sandbox` template from it on
every host, a replacement included: it checks the image's cosign signature against `sandbox-image.yml` on main with
the trusted root pinned beside it, so a booting host needs ghcr.io and no Sigstore service. Then run the contract suite
(below).

## Production

`production.tfvars` sets `stack = "production"`, an `m8i.xlarge` with 5120 hugepages (10 running sandboxes, as on
develop) and a 400 GB disk. Set the agent's `E2B_SLOT_CAPACITY` to the same ten. Every name gets the
suffix `-production`. Each stack has its own workspace: `default` holds develop, `production` holds production. An apply whose `stack` does not match the workspace stops at a precondition.

    tofu workspace select -or-create production
    tofu plan -out=<private dir>/e2b.tfplan -var-file=production.tfvars

## Cutting over to a new machine

Change a live environment's host by standing up a new one beside it, never by applying in place: an in-place apply
can replace the egress log or DNS firewall under a serving host. A cutover stack is the environment's name with the
next unused number (`production-2`), in a workspace of that name. `step2-e2b-host.sh` applies only `develop` and
`production`, so run the cutover by hand:

    tofu workspace select -or-create production-2
    tofu plan -out=<private dir>/e2b.tfplan -var-file=production.tfvars -var stack=production-2 \
      -var sandbox_image=$(../../e2b-template/wait-for-image.sh)
    tofu apply <private dir>/e2b.tfplan

The new host mints its own team key, and the agent re-apply below moves the agent to it. A host booted from an
image baked before templates came from the signed image keeps that image's key on disk: cut over from one with
`-var ami=<that image>` and `-var team_key_from_stack=<the live stack's name>`, which reads the key from the live
stack's parameter. Then:

1. Check the new host: the `<new stack name>-host-config` association shows **Success**, `sandbox` is listed, the
   contract suite passes.
2. Re-apply the agent root with `-var e2b_name=<new stack name>` (`step3-agent-pair.sh apply -var e2b_name=...`; a
   later `-var` wins) and run its `deploy.sh`. That moves the peering, the agent's E2B URLs and the team key's
   parameter.
3. Set the environment's `E2B_HOST_GROUP_*` variable to the new stack's name.
4. Keep the old stack for about an hour. Going back in that window is step 2 with the old name. Then
   `tofu destroy` it in its own workspace; its VPC cannot be deleted while the agent still peers with it.

## Template builds from CI

`.github/workflows/agent-service-deploy.yml` rebuilds the template on every production run and on a preview run with
`build_template`; a host already on that image builds nothing. It assumes a role
from `ci-role/`: `<prefix>-ci-develop` for the develop host and `<prefix>-ci-production` for production's (`alpha-e2b` unless `e2b_name_prefix` says otherwise).
`ci-role/` has its own state in the same bucket, so a cutover's `tofu destroy` never takes the roles, and it finds
hosts by tag, so a new host needs no change there. `deploy/aws/standup/step1-ci-roles.sh` applies it.

After a change to the template's build inputs merges, preview needs such a run from `main`. That job only warns when it
fails, so read "ready in" and "smoke: ok" in its log.

On a stack that sets `sandbox_image`, the host-config association rebuilds the template from that image within 30
minutes, undoing the CI build. There, apply the stack with the new image as well. A production run stays red (the
"Production's sandbox template is this release's" job) until the host has the release's image before the run starts.

## Changing the hugepage count

Every running sandbox reserves its whole guest memory from the host's hugepage pool, so `hugepages` divided by the
template's `memoryMB` is how many conversations can run code at once; a paused sandbox gives its pages back. The apply
writes the count into the host's `.env` at first boot only. On a live host, over SSM, set `HUGEPAGES=` in
`/opt/e2b/.env` and run `docker compose up -d --wait` in `/opt/e2b`: `host-setup` re-applies the sysctl and the
orchestrator needs no restart. A new template size takes a rebuild (`../../e2b-template/build-on-host.sh`).

## Run the contract suite

On the host itself, over SSM, so the team key never leaves it:

    ../../e2b-template/run-contract-on-host.sh <instance id> <profile>

It exits with pytest's code, or 3 when the host's SSM agent is offline and the suite never ran.

`tofu destroy` in the stack's workspace removes the stack.
