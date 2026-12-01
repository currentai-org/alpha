# Custodial KMS keys

One deployment's custodial master key, its alias, the role that deployment's Vercel builds assume with their OIDC
token, and an alarm on the changes that could strand or open the key. `docs/aws-org-standup.md`, step 6,
explains what the key does and how a move rewraps onto a new one.

One stack per deployment, each in its own workspace. The names follow the stack: alias `aipotluck-custodial-<stack>`,
role `aipotluck-custodial-kms-<stack>`.

| Deployment | Workspace and `stack` | `vercel_projects` | `vercel_environment` |
| --- | --- | --- | --- |
| preview | `default`, `preview` | `["aipotluck.org", "aipotluck-alpha"]` | `preview` |
| production | `prd`, `prd` | `["aipotluck.org", "aipotluck-alpha"]` | `production` |
| an event instance | `<name>`, `<name>` | `["aipotluck-<name>"]` | `production` |

## Apply

    AWS_PROFILE=<keys account> tofu init -reconfigure -backend-config="bucket=<state bucket>" -backend-config=region=eu-central-1
    AWS_PROFILE=<keys account> tofu workspace select -or-create prd     # default for preview
    AWS_PROFILE=<keys account> tofu plan -out=<private dir>/keys.tfplan -var stack=prd -var vercel_team=<vercel team> \
      -var 'vercel_projects=["aipotluck.org","aipotluck-alpha"]' -var vercel_environment=production
    AWS_PROFILE=<keys account> tofu apply <private dir>/keys.tfplan

Read the plan before applying it. The state bucket is the keys account's own (`docs/aws-org-standup.md`, step 0).

The first stack applied in an account passes `-var create_oidc_provider=true`; the account has one Vercel provider
and every later stack reads it. The Vercel project needs OIDC on, in team issuer mode.

Set `CUSTODIAL_MASTER_KMS_KEYS` (`{"<kid>":"<key_arn>"}`), `CUSTODIAL_KMS_ROLE_ARN` (`role_arn`) and
`CUSTODIAL_MASTER_ACTIVE` (`<kid>`) in the deployment's secrets. Two entries cannot share a kid, so a new key
gets a new one, such as `prd-<year>-<month>`.

## What the key policy allows

- The account administers the key (aliases, policy, enable and disable, deletion) and cannot `Encrypt`, `Decrypt`,
  `ReEncrypt` or `CreateGrant`. It can still change the policy, and the alarm reports that.
- The role may `Encrypt`, `Decrypt`, `ReEncryptFrom` and `ReEncryptTo`, only when the call's encryption context is
  exactly `alpha-custodial-owner`, the key the app sets (`custodialCrypto.ts`).
- `rewrap_principal_arns` may `ReEncryptTo` under the same condition, for a rewrap run from a laptop. Empty it after.
- `app_principal_arns` get what the role gets, under the same condition: the app run off Vercel, such as
  `deploy/aws`'s `host_role_arn`. A role in another account also needs its own identity policy on this key
  (`deploy/aws`'s `custodial_key_arns`).

## Moving to a new key

1. Apply the new stack with `previous_key_arns` set to the deployment's old key ARN, and `rewrap_principal_arns` set
   to whoever runs the rewrap.
2. On each old key, its owner adds a key-policy statement letting the new role `Decrypt` and `ReEncryptFrom`, and the
   rewrap caller `ReEncryptFrom`. A key in another account needs both its policy and the caller's to allow the call,
   so the rewrap caller also needs an identity policy granting `kms:ReEncryptFrom` on each old key ARN. The old key
   must be in this stack's `region`: `ReEncrypt` cannot cross regions.
3. Switch the deployment's secrets, rewrap (`docs/aws-org-standup.md`, step 6), then empty both lists and apply again.

## Alarm

An EventBridge rule sends `ScheduleKeyDeletion`, `DisableKey`, `PutKeyPolicy` and `CreateGrant` on the key to the SNS
topic in `alarm_topic_arn`; `alarm_email` subscribes an address, which must confirm. The rule matches CloudTrail
management events. Check it once after the first apply: schedule the key's deletion and cancel it straight away
(`aws kms schedule-key-deletion`, then `aws kms cancel-key-deletion` and `aws kms enable-key`, since a cancelled key
comes back disabled and refuses every call until enabled). The email should arrive for the schedule. Do this before
any file is sealed under the key. If none does, the account needs a CloudTrail trail. Where an organization policy
denies `ScheduleKeyDeletion`, `aws kms disable-key` then `aws kms enable-key` checks the same rule.
