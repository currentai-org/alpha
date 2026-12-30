# Currentbot's dev release role

The bot's repository releases to dev from GitHub Actions: its `release-dev.yml` runs `../release.sh --env dev release`
and then the replay gate. This stack is the AWS role that workflow signs in to. It has its own state, so applying it
never plans the bots' stack, which also holds production.

| Question | Answer |
| --- | --- |
| Who can use it | `release-dev.yml` as it is on `main`. No other workflow, branch or pull request |
| What it can do | run commands on the host tagged `Name=currentbot-dev`, and put images in that host's bucket |
| What it reads of production | the settings parameter, which holds no secret: the gate replays with them |
| What it can't limit | `ec2:DescribeInstances` and `ssm:GetCommandInvocation` take no single host. A command's result needs its id, and the role can't list ids |

**A command on the host runs as root**, so a change to `release-dev.yml`, `release.sh` or the replay scripts on `main`
can reach whatever the dev host can read, dev's secrets included. Keep those files under review.

## Apply

The account needs GitHub's OIDC provider already. `STATE_BUCKET` is the account's state bucket.

```bash
cd deploy/aws/currentbot/dev-release
prefix=$(gh api repos/currentai-org/currentbot/actions/oidc/customization/sub --jq .sub_claim_prefix)
tofu init -input=false -reconfigure -backend-config=bucket="$STATE_BUCKET" -backend-config=region=eu-central-1
tofu plan -input=false -out=role.tfplan -var github_subject_prefix="$prefix"
tofu apply -input=false role.tfplan && rm role.tfplan
tofu output -raw role_arn
```

The plan adds two resources, the role and its policy, and changes nothing else. Put the ARN in the bot repository's
Actions variable `DEV_RELEASE_ROLE_ARN`. It is not a secret.

GitHub builds the subject from the repository's ids when the repository was made after 2026-07-15, or has opted in.
`sub_claim_prefix` has the form in use, so don't write it by hand.
([GitHub](https://docs.github.com/en/actions/reference/security/oidc),
[AWS](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html))
