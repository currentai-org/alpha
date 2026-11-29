# The custodial file keys' KMS key and the Vercel OIDC role that reaches it (README.md). One stack per deployment, each
# in its own workspace: default is preview. The account comes from AWS_PROFILE, so a new account is the same apply
# with a different profile and state bucket. Laid out as ../../../storage-backup/deploy/aws/ is.

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  # State holds no secret: a key's material never leaves KMS, and the role is assumed with Vercel's OIDC token, so
  # no access key exists. Bucket and region are passed at init.
  backend "s3" {
    key          = "custodial-kms/terraform.tfstate"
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

# An apply whose stack disagrees with its workspace would rename one deployment's key and role into another's.
resource "terraform_data" "stack_matches_workspace" {
  lifecycle {
    precondition {
      condition     = var.stack == (terraform.workspace == "default" ? "preview" : terraform.workspace)
      error_message = "stack ${var.stack} does not match workspace ${terraform.workspace}: select the workspace that holds this stack's state."
    }
  }
}

data "aws_caller_identity" "this" {}
data "aws_partition" "this" {}

locals {
  account     = data.aws_caller_identity.this.account_id
  root_arn    = "arn:${data.aws_partition.this.partition}:iam::${local.account}:root"
  issuer_host = "oidc.vercel.com/${var.vercel_team}"
  audience    = "https://vercel.com/${var.vercel_team}"
  subjects    = [for p in var.vercel_projects : "owner:${var.vercel_team}:project:${p}:environment:${var.vercel_environment}"]
  name        = "${var.name_prefix}-custodial-${var.stack}"
  # The one encryption-context key the app sets on every call (custodialCrypto.ts, ownerContext).
  context_key = "alpha-custodial-owner"
  tags = merge(var.extra_tags, {
    app   = var.name_prefix
    env   = var.stack
    stack = "custodial-kms"
  })
}
