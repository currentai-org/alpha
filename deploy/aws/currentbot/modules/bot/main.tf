# One Currentbot environment (dev or prd) on its own EC2 host: its own role, KMS key, parameters, data volume, image
# bucket and network. Nothing here reads another environment's parameters, and no two environments share a host.

terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

locals {
  # The bot's name on the host and in SSM: its run, heal and release scripts (currentbot-<env>-run), unit, container,
  # /var/lib/currentbot-<env>, the parameter prefix /currentbot-<env>/ and the instance's Name tag.
  bot = "currentbot-${var.env}"
  # The AWS resources' names: currentbot-<env> unless the root passes another for a stack it adopted (var.name).
  name = coalesce(var.name, local.bot)
  tags = merge(var.tags, { project = "currentbot", env = var.env })
  # The host reads exactly these parameters, which release.sh writes: the secrets in secrets.txt (SecureString,
  # under this environment's key) and config, the bot's non-secret settings (channels, users, the model) as
  # KEY=VALUE lines (the names in config.txt). secrets.txt is the one list of secrets; release.sh reads both.
  secrets = compact(split("\n", file("${path.module}/secrets.txt")))
  # The secrets in secrets.txt the bot can start without, which the host skips when their parameter does not exist:
  # the Linear OAuth client pair (with it, the bot mints its Linear token at each start and refuses to start if that
  # fails; without it, it uses LINEAR_API_TOKEN), the task-tracker pair (the tool is on only when both are set) and the
  # routing App's three keys (routing is on only when they, CURRENTBOT_ROUTE_REPOS and the task-tracker pair are set) and
  # the Axiom pair, a read-only query token and the organization's id (the log reads are on only when both are set).
  optional = compact(split("\n", file("${path.module}/optional-secrets.txt")))
  prefix   = "/${local.bot}"
  # Every parameter this host's policy lets it read, by name: the bot's own (above), then those only the host's root
  # reads (var.host_parameters).
  readable = concat(local.secrets, ["config"], var.host_parameters)
  vpc_cidr = coalesce(var.vpc_cidr, var.env == "prd" ? "10.50.0.0/24" : "10.51.0.0/24")
  # Each parameter's ARN, built from its name: the parameters are not resources here, so nothing in this root reads
  # their values. A name that begins with "/" appears in its ARN without that slash.
  parameter_arn = "arn:${data.aws_partition.this.partition}:ssm:${var.region}:${data.aws_caller_identity.this.account_id}:parameter${local.prefix}"
}

data "aws_caller_identity" "this" {}
data "aws_partition" "this" {}
