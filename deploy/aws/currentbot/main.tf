# Currentbot, the Slack intake agent, on one EC2 host (README.md). Slack Socket Mode means nothing connects in: no
# load balancer, no DNS name, no certificate. One stack per account, in the default workspace. The account comes from
# AWS_PROFILE and the region from var.region.

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  # State holds no secret: this root creates no SSM parameter, so nothing here ever reads one. release.sh writes the
  # parameters the host reads, and this root names them in the host's policy. The bucket and region are passed at init
  # (README).
  backend "s3" {
    key          = "currentbot/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.33, < 7.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = local.tags
  }
}

# One stack per account: a second workspace would build a second bot on the same Slack app, and Slack splits a Socket
# Mode app's events between its connections.
resource "terraform_data" "one_stack" {
  lifecycle {
    precondition {
      condition     = terraform.workspace == "default"
      error_message = "Currentbot runs once per account, in the default workspace; select it."
    }
  }
}

locals {
  name = "currentbot"
  tags = merge(var.extra_tags, { project = "currentbot" })
  # The host reads exactly these parameters, which release.sh writes: the eleven secrets in secrets.txt (SecureString,
  # under this stack's key) and config, the bot's non-secret settings (channels, users, the model) as KEY=VALUE lines.
  # secrets.txt is the one list; release.sh reads it too.
  secrets = compact(split("\n", file("${path.module}/secrets.txt")))
  prefix  = "/${local.name}"
  # Each parameter's ARN, built from its name: the parameters are not resources here, so nothing in this root reads
  # their values. A name that begins with "/" appears in its ARN without that slash.
  parameter_arn = "arn:${data.aws_partition.this.partition}:ssm:${var.region}:${data.aws_caller_identity.this.account_id}:parameter${local.prefix}"
}

data "aws_caller_identity" "this" {}
data "aws_partition" "this" {}
