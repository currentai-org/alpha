# The role that releases Currentbot to dev from GitHub Actions (README.md beside this file). It has its own state, so
# applying it never plans the bots' own stack (..), which also holds production.

terraform {
  required_version = "~> 1.13" # OpenTofu: the lock file's providers are registry.opentofu.org's
  backend "s3" {
    key          = "currentbot-dev-release/terraform.tfstate"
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
    tags = { project = "currentbot", env = "dev" }
  }
}

data "aws_caller_identity" "me" {}

# One per account and already there: other roles use it too, so this stack only reads it.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

# The dev host, found by the tags release.sh finds it by. Only its bucket's name is taken from here.
data "aws_instance" "dev" {
  filter {
    name   = "tag:project"
    values = ["currentbot"]
  }
  filter {
    name   = "tag:Name"
    values = ["currentbot-dev"]
  }
  filter {
    name   = "instance-state-name"
    values = ["pending", "running", "stopping", "stopped"]
  }
}

locals {
  bucket = "arn:aws:s3:::${data.aws_instance.dev.tags["currentbot:images-bucket"]}"
  github = "token.actions.githubusercontent.com"
}

resource "aws_iam_role" "release" {
  name                 = "currentbot-dev-release"
  description          = "Releases Currentbot to dev from GitHub Actions"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      # One workflow file, as it is on main. The branch alone is not enough: other workflows of the repository run on
      # main with a token of their own, the coding agent's among them. The subject carries the owner's and the
      # repository's ids, which a renamed or re-created repository does not get.
      # AWS lists job_workflow_ref among the claims it checks for GitHub:
      # https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html#condition-keys-wif
      Condition = {
        StringEquals = {
          "${local.github}:aud"              = "sts.amazonaws.com"
          "${local.github}:sub"              = "${var.github_subject_prefix}:ref:refs/heads/main"
          "${local.github}:job_workflow_ref" = "${var.github_repository}/.github/workflows/release-dev.yml@refs/heads/main"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "release" {
  name = "release"
  role = aws_iam_role.release.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # A shell on the dev host, as root: release.sh and the replay gate both work through it. It reaches whatever
        # that host may read, dev's own secrets included.
        Sid       = "ShellOnTheDevHost"
        Effect    = "Allow"
        Action    = "ssm:SendCommand"
        Resource  = "arn:aws:ec2:${var.region}:${data.aws_caller_identity.me.account_id}:instance/*"
        Condition = { StringEquals = { "aws:ResourceTag/project" = "currentbot", "aws:ResourceTag/Name" = "currentbot-dev" } }
      },
      {
        Sid      = "WithTheShellDocument"
        Effect   = "Allow"
        Action   = "ssm:SendCommand"
        Resource = "arn:aws:ssm:${var.region}::document/AWS-RunShellScript"
      },
      {
        # Neither call can be limited to one host. A command's result needs its id, and this role may not list ids.
        Sid      = "FindTheHostAndReadResults"
        Effect   = "Allow"
        Action   = ["ec2:DescribeInstances", "ssm:GetCommandInvocation"]
        Resource = "*"
      },
      {
        Sid      = "DevImages"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:AbortMultipartUpload"]
        Resource = ["${local.bucket}/images/*", "${local.bucket}/pinned/*"]
      },
      {
        # release.sh keeps the last two releases by tag (../pins.sh).
        Sid      = "DevPins"
        Effect   = "Allow"
        Action   = ["s3:GetObjectTagging", "s3:PutObjectTagging"]
        Resource = "${local.bucket}/pinned/*"
      },
      {
        Sid       = "ListDevPins"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.bucket
        Condition = { StringLike = { "s3:prefix" = "pinned/*" } }
      },
      {
        # The gate replays with production's settings. This parameter holds no secret.
        Sid      = "SettingsTheGateReads"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.me.account_id}:parameter/currentbot-prd/config"
      },
    ]
  })
}

output "role_arn" {
  value = aws_iam_role.release.arn
}
