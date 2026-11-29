# Alpha on AWS from its published image: one EC2 host running the web container, RDS Postgres for the database and
# an S3 bucket for people's files (README.md). One stack per workspace: default is the first, any other workspace
# is a stack of that name. The account comes from AWS_PROFILE and the region from var.region.

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  # State holds no secret: the database password lives in the Secrets Manager secret RDS manages, and the app's
  # keys in a Secrets Manager secret whose value stack.sh writes, never this state. The bucket and region are passed at init (README).
  backend "s3" {
    key          = "web/terraform.tfstate"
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

# An apply whose stack disagrees with its workspace would rename one stack's host and database into the other's.
resource "terraform_data" "stack_matches_workspace" {
  lifecycle {
    precondition {
      condition     = var.stack == (terraform.workspace == "default" ? "web" : terraform.workspace)
      error_message = "stack ${var.stack} does not match workspace ${terraform.workspace}: select the workspace that holds this stack's state (default holds the stack named web)."
    }
  }
}

locals {
  name = var.stack == "web" ? "alpha-web" : "alpha-web-${var.stack}"
  tags = merge(var.extra_tags, { project = "alpha-web", stack = var.stack })
  rds  = var.database == "rds"
  s3   = var.files == "s3"
}

data "aws_caller_identity" "this" {}
