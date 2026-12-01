# The nightly storage backup on AWS (README.md): the snapshot bucket, and one small host whose systemd timer runs the
# job with a write-only instance role (no IAM user or access key). One stack per environment, each in its own workspace: default is preview.
# The account comes from AWS_PROFILE and the region from var.region, so a second account is the same apply with a
# different profile and state bucket. Laid out as
# ../../../agent-service/deploy/aws/agent/ is.

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  # State holds no secret: the job's env lives in an SSM parameter deploy.sh writes from Doppler, and the job writes
  # with the host's role, so there is no access key anywhere. Bucket and region are passed at init.
  backend "s3" {
    key          = "storage-backup/terraform.tfstate"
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

# An apply whose stack disagrees with its workspace would rename one environment's bucket and host into the other's.
resource "terraform_data" "stack_matches_workspace" {
  lifecycle {
    precondition {
      condition     = var.stack == (terraform.workspace == "default" ? "preview" : terraform.workspace)
      error_message = "stack ${var.stack} does not match workspace ${terraform.workspace}: select the workspace that holds this stack's state."
    }
  }
}

locals {
  name      = "potluck-storage-backup-${var.stack}"
  tags      = merge(var.extra_tags, { project = "storage-backup", stack = var.stack })
  env_param = "/${local.name}/env"
}

data "aws_caller_identity" "this" {}
