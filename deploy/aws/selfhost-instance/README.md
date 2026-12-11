# One host per self-host preset

This stands up one EC2 host that runs Alpha the way the top-level README tells a stranger to. Cloud-init
clones a release tag, runs `deploy/setup.sh` with a preset's saved answers, and starts `deploy/compose.yaml`
with the tag's image pinned by digest. Caddy runs in front for HTTPS. Each preset gets its own host, VPC and
state, at `<preset>.selfhost.aipotluck.org`, so every preset `setup.sh` offers is run the way people run it.

| File | What it is |
| --- | --- |
| `presets/<preset>.env` | The answers `setup.sh` would otherwise ask for. No secrets. |
| `main.tf`, `variables.tf` | The VPC, the host, its role and its Elastic IP. |
| `cloud-init.sh.tftpl` | The README's steps, unattended. The log is `/var/log/alpha-selfhost-boot.log` on the host. |
| `selfhost.sh` | Stand up, check or tear down a preset. |

## Stand one up

```sh
AWS_PROFILE=<profile> SELFHOST_ACCOUNT=<account id> \
SELFHOST_MODEL_URL=... SELFHOST_MODEL_KEY=... \
  deploy/aws/selfhost-instance/selfhost.sh up box-provider 0.3.0-preview.35
```

`up` does these steps in order:

1. It writes the model URL and key as SSM SecureStrings under `/selfhost-dogfood/<preset>/`. Neither value
   goes on a command line, into state or into user data.
2. It resolves the image digests and inits state at `selfhost-dogfood/<preset>.tfstate`.
3. It plans and prints the plan, then refuses if the plan would change or remove anything not tagged
   `purpose=selfhost-dogfood`, or replace anything but the host.
4. It applies, then points DNS at the host's address, using the Vercel CLI when `SELFHOST_VERCEL_SCOPE` and
   `SELFHOST_DNS_ZONE` are set. Otherwise it prints the record to add.
5. It waits for `/chat/api/version` to report the tag, then runs `deploy/smoke.sh` for one cited, web-searched
   turn.

A new tag or a changed answers file builds a new host, which is how a stranger would upgrade.

## Add a preset

Add `presets/<name>.env` and a size in `selfhost.sh`'s `case`, taken from `deploy/features.json`'s `boxes`,
then run `selfhost.sh up <name> <tag>`. Nothing else changes.

## Guests and the key

Signed-out guests can chat, and the smoke test relies on that. Every turn spends the model key, so each host
sets `GLOBAL_DAILY_REQUEST_CAP` (the `daily_request_cap` variable, 300 by default).

## Take one down

```sh
AWS_PROFILE=<profile> SELFHOST_ACCOUNT=<account id> deploy/aws/selfhost-instance/selfhost.sh down box-provider
```

`down` destroys the host and removes the parameters and the DNS record. It then lists everything still tagged
`purpose=selfhost-dogfood` with that preset, and fails unless the list is empty.
