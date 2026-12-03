# Currentbot, the Slack intake agent, on one EC2 host (README.md). Slack Socket Mode means nothing connects in: no
# load balancer, no DNS name, no certificate. One stack per account, in the default workspace. The account comes from
# AWS_PROFILE and the region from var.region.

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  # State holds no secret: the eleven secret parameters are created holding "unset", and release.sh writes their values
  # as new versions this root ignores. The bucket and region are passed at init (README).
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
  # The host reads exactly these parameters. The eleven secrets are SecureString; config holds the bot's non-secret
  # settings (channels, users, the model) as KEY=VALUE lines.
  secrets = [
    "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "LINEAR_API_TOKEN", "MISTRAL_CHAT_API_KEY",
    "NOTION_API_TOKEN", "LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET",
    "GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY", "OSO_API_KEY",
  ]
  prefix = "/${local.name}"
  # IAM Identity Center's administrator permission set, whichever region and suffix it was created with.
  admin_role_arn = "arn:aws:iam::${data.aws_caller_identity.this.account_id}:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_AdministratorAccess_*"
}

data "aws_caller_identity" "this" {}
