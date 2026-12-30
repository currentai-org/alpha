# Currentbot's production release role

The AWS half of releasing production from GitHub Actions. The other half is `release-prd.yml` in the bot's repository, and
nothing is released while that repository's variable `PRD_RELEASES` is anything but `on`.

| Question | Answer |
| --- | --- |
| Who can use it | `release-prd.yml` as it is on `main`. No other workflow, branch or pull request |
| What it can do | send the document `currentbot-prd-release` to the host tagged `Name=currentbot-prd`. It gets no shell |
| What the document takes | the digest of an image in the bot's own registry, and nothing else |
| What the document does | `switch.sh`: switch to that image, wait for it to be healthy, watch it for 30 minutes, and put the previous one back by itself if it misbehaves |
| What it can't limit | `ec2:DescribeInstances` and `ssm:GetCommandInvocation` take no single host. A command's result needs its id, and the role can't list ids |

The host doesn't check the image's signature. The workflow does that before it signs in to AWS.

The image has to name its commit in the label `org.opencontainers.image.revision`, or the document refuses it. The watcher
is the copy the bot's `replay/pin-prd.sh` last put on the host.

## Apply

As in [dev-release](../dev-release/README.md#apply), from this folder. The plan adds three resources, the document, the
role and its policy, and changes nothing else. The ARN goes in the bot repository's Actions variable
`PRD_RELEASE_ROLE_ARN`. It is not a secret.
