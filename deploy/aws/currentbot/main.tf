# Currentbot, the Slack intake agent, one EC2 host per environment (README.md). Slack Socket Mode means nothing connects in: no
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
# Mode app's events between its connections. Environments are module instances in this one stack, each with its own
# Slack app.
resource "terraform_data" "one_stack" {
  lifecycle {
    precondition {
      condition     = terraform.workspace == "default"
      error_message = "Currentbot runs once per account, in the default workspace; select it."
    }
  }
}

locals {
  tags = merge(var.extra_tags, { project = "currentbot" })
}

# One bot per environment, each on its own host (modules/bot). An account runs the environments var.bots names: in the
# organization, dev in the development account and prd in the production account.
module "bot" {
  source   = "./modules/bot"
  for_each = var.bots

  env                      = each.key
  name                     = each.value.name
  region                   = var.region
  vpc_cidr                 = each.value.vpc_cidr
  instance_type            = each.value.instance_type
  data_gb                  = each.value.data_gb
  ami                      = each.value.ami
  data_snapshot            = each.value.data_snapshot
  fixed_address            = each.value.fixed_address
  private_link_to          = each.value.private_link_to
  host_parameters          = each.value.host_parameters
  tags                     = local.tags
  permissions_boundary_arn = var.permissions_boundary_arn
  iam_path                 = var.iam_path
  alarm_topic_arn          = aws_sns_topic.alerts.arn
}
